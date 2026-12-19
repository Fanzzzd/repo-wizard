fn main() {
    println!("cargo:rerun-if-env-changed=REPO_WIZARD_RELEASE_TAG");
    #[cfg(feature = "desktop")]
    tauri_build::build()
}
