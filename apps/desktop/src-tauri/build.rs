fn main() {
    match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("macos") => {
            cc::Build::new()
                .file("src/listening_devices/macos.c")
                .flag("-fblocks")
                .compile("listening_devices");
            for framework in ["CoreAudio", "CoreFoundation", "IOKit"] {
                println!("cargo:rustc-link-lib=framework={framework}");
            }
        }
        Ok("windows") => {
            cc::Build::new()
                .cpp(true)
                .file("src/listening_devices/windows.cpp")
                .compile("listening_devices");
            println!("cargo:rustc-link-lib=ole32");
            println!("cargo:rustc-link-lib=uuid");
        }
        _ => {}
    }
    tauri_build::build()
}
