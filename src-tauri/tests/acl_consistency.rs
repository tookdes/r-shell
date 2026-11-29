use std::{fs, path::PathBuf};

fn manifest_path(relative: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(relative)
}

#[test]
fn invoke_handler_acl_manifest_and_main_capability_stay_in_sync() {
    let lib = fs::read_to_string(manifest_path("src/lib.rs")).expect("read src/lib.rs");
    let build = fs::read_to_string(manifest_path("build.rs")).expect("read build.rs");
    let capability =
        fs::read_to_string(manifest_path("capabilities/default.json")).expect("read capability");

    let handler = lib
        .split(".invoke_handler(tauri::generate_handler![")
        .nth(1)
        .and_then(|tail| tail.split("])").next())
        .expect("invoke_handler block");

    let mut commands = Vec::new();
    for line in handler.lines() {
        let line = line
            .split("//")
            .next()
            .unwrap_or("")
            .trim()
            .trim_end_matches(',');
        if line.is_empty() {
            continue;
        }
        let command = line.rsplit("::").next().expect("command name");
        commands.push(command.to_string());
    }

    assert!(!commands.is_empty(), "expected registered Tauri commands");
    for command in commands {
        assert!(
            build.contains(&format!("\"{command}\"")),
            "{command} is registered in invoke_handler! but missing from build.rs ACL manifest"
        );
        let permission = format!("allow-{}", command.replace('_', "-"));
        assert!(
            capability.contains(&format!("\"{permission}\"")),
            "{command} is registered in invoke_handler! but {permission} is missing from default capability"
        );
    }

    assert!(
        !capability.contains(r#""path": "**""#),
        "default capability must not restore unrestricted filesystem scope"
    );
}
