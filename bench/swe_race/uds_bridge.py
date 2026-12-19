"""Loopback-only TCP to Unix socket bridge and multiplexed stdio relay for the offline solver."""
import argparse
import socket
import socketserver
import struct
import sys
import threading

HEADER = struct.Struct("!IBI")
MAX_FRAME = 65536
OPEN, DATA, FIN, RST = 1, 2, 3, 4


def copy(source, destination):
    try:
        while data := source.recv(MAX_FRAME):
            destination.sendall(data)
    except OSError:
        pass
    finally:
        try:
            destination.shutdown(socket.SHUT_WR)
        except OSError:
            pass


class Forward(socketserver.BaseRequestHandler):
    def handle(self):
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as upstream:
                upstream.connect(self.server.socket_path)
                upload = threading.Thread(target=copy, args=(self.request, upstream), daemon=True)
                upload.start()
                copy(upstream, self.request)
                upload.join()
        except OSError:
            pass


class Bridge(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, socket_path, port=18080):
        self.socket_path = str(socket_path)
        super().__init__(("127.0.0.1", port), Forward)


class _Mux:
    """Multiplex concurrent duplex sockets over one stdio pipe without blocking or frame tearing."""

    def __init__(self, reader, writer):
        self.reader = reader
        self.writer = writer
        self.write_lock = threading.Lock()
        self.state_lock = threading.Lock()
        self.conns = {}
        self.closed = False

    def send_frame(self, conn_id, kind, payload=b""):
        with self.write_lock:
            if self.closed:
                return False
            try:
                self.writer.write(HEADER.pack(conn_id, kind, len(payload)))
                if payload:
                    self.writer.write(payload)
                self.writer.flush()
                return True
            except OSError:
                self.closed = True
                return False

    def read_exact(self, size):
        buf = bytearray()
        while len(buf) < size:
            chunk = self.reader.read(size - len(buf))
            if not chunk:
                raise EOFError
            buf.extend(chunk)
        return bytes(buf)

    def register(self, conn_id, sock):
        entry = {"sock": sock, "local_eof": False, "remote_eof": False}
        with self.state_lock:
            self.conns[conn_id] = entry
        return entry

    def mark_done(self, conn_id, side):
        sock = None
        with self.state_lock:
            entry = self.conns.get(conn_id)
            if not entry:
                return
            entry[side] = True
            if entry["local_eof"] and entry["remote_eof"]:
                self.conns.pop(conn_id, None)
                sock = entry["sock"]
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    def drop(self, conn_id):
        with self.state_lock:
            entry = self.conns.pop(conn_id, None)
        if entry is not None:
            try:
                entry["sock"].close()
            except OSError:
                pass

    def close_all(self):
        with self.write_lock:
            self.closed = True
        with self.state_lock:
            entries = list(self.conns.values())
            self.conns.clear()
        for entry in entries:
            try:
                entry["sock"].close()
            except OSError:
                pass

    def pump_socket(self, conn_id, sock):
        aborted = False
        try:
            while data := sock.recv(MAX_FRAME):
                if not self.send_frame(conn_id, DATA, data):
                    aborted = True
                    return
        except OSError:
            aborted = True
        finally:
            if aborted:
                self.send_frame(conn_id, RST)
                self.drop(conn_id)
            else:
                self.send_frame(conn_id, FIN)
                self.mark_done(conn_id, "local_eof")

    def serve_reads(self, on_open=None):
        try:
            while True:
                conn_id, kind, size = HEADER.unpack(self.read_exact(HEADER.size))
                if size > MAX_FRAME:
                    raise ValueError("invalid relay frame")
                payload = self.read_exact(size) if size else b""
                if kind == OPEN:
                    if on_open is not None:
                        on_open(conn_id)
                elif kind == DATA:
                    with self.state_lock:
                        entry = self.conns.get(conn_id)
                    if entry is not None:
                        try:
                            entry["sock"].sendall(payload)
                        except OSError:
                            self.send_frame(conn_id, RST)
                            self.drop(conn_id)
                elif kind == FIN:
                    with self.state_lock:
                        entry = self.conns.get(conn_id)
                    if entry is not None:
                        try:
                            entry["sock"].shutdown(socket.SHUT_WR)
                        except OSError:
                            pass
                        self.mark_done(conn_id, "remote_eof")
                elif kind == RST:
                    self.drop(conn_id)
                else:
                    raise ValueError("unknown relay frame kind")
        except (EOFError, OSError, ValueError):
            pass
        finally:
            self.close_all()


def relay_host(path, reader, writer):
    # A guest can only open this one preselected, cell-specific socket.
    mux = _Mux(reader, writer)

    def on_open(conn_id):
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.connect(str(path))
        except OSError:
            mux.send_frame(conn_id, RST)
            return
        mux.register(conn_id, sock)
        threading.Thread(target=mux.pump_socket, args=(conn_id, sock), daemon=True).start()

    mux.serve_reads(on_open=on_open)


def relay_guest(path):
    # A macOS socket inode shared with a Linux VM has no Linux listener.
    # Terminate the guest UDS here and multiplex streams over docker exec -i.
    mux = _Mux(sys.stdin.buffer, sys.stdout.buffer)
    reader_thread = threading.Thread(target=mux.serve_reads, daemon=True)
    reader_thread.start()
    next_id = 1
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(path)
        listener.listen(64)
        print("READY", file=sys.stderr, flush=True)
        try:
            while not mux.closed:
                sock, _ = listener.accept()
                conn_id = next_id
                next_id += 1
                mux.register(conn_id, sock)
                if not mux.send_frame(conn_id, OPEN):
                    mux.drop(conn_id)
                    break
                threading.Thread(target=mux.pump_socket, args=(conn_id, sock), daemon=True).start()
        except OSError:
            pass
        finally:
            mux.close_all()
            reader_thread.join(timeout=5)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", default="/run/broker/broker.sock")
    parser.add_argument("--port", type=int, default=18080)
    parser.add_argument("--relay", action="store_true")
    args = parser.parse_args()
    if args.relay:
        return relay_guest(args.socket)
    with Bridge(args.socket, args.port) as bridge:
        print("READY", file=sys.stderr, flush=True)
        bridge.serve_forever()


if __name__ == "__main__":
    main()
