export function getLockfileRoast(filename: string) {
  return (
    filename +
    ' is a lockfile or generated bundle. Remove it if it is unrelated to the task.'
  );
}
