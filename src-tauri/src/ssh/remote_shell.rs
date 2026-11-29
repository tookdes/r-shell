use std::fmt::Write;

/// Run a single-line POSIX script with arguments independently of the login shell.
/// Fish/tcsh disagree with POSIX quoting rules, so encode unsafe bytes as octal
/// escapes and decode them only after control reaches `sh`.
pub(crate) fn sh_with_args(script: &str, args: &[&str]) -> String {
    debug_assert!(!script.contains(['\'', '\n', '!']));
    let mut command = format!(
        r#"sh -c 'for arg; do arg=$(printf "%b." "$arg"); shift; set -- "$@" "${{arg%.}}"; done; {script}' sh"#
    );
    for arg in args {
        command.push_str(" '");
        for byte in arg.bytes() {
            match byte {
                b'\'' | b'\\' | b'!' | 0..=31 | 127..=255 => {
                    let _ = write!(command, "\\0{byte:03o}");
                }
                _ => command.push(char::from(byte)),
            }
        }
        command.push('\'');
    }
    command
}

#[cfg(test)]
mod tests {
    use super::sh_with_args;

    #[test]
    fn encodes_shell_sensitive_and_non_ascii_bytes() {
        let command = sh_with_args(r#"printf "%s" "$1""#, &["a'b\\c!\n采购"]);
        assert!(command.starts_with("sh -c '"));
        assert!(command.contains("\\0047"));
        assert!(command.contains("\\0134"));
        assert!(command.contains("\\0041"));
        assert!(command.contains("\\0012"));
        assert!(command.contains("\\0347"));
    }
}
