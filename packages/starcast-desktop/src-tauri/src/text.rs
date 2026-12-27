//! Words of the page that show outside of it.

/// One line without control characters, and not longer than `max` characters.
pub fn one_line(text: &str, max: usize) -> String {
    let words: Vec<_> = text
        .split(|letter: char| letter.is_whitespace() || is_hidden(letter))
        .filter(|word| !word.is_empty())
        .collect();
    let line = words.join(" ");
    if line.chars().count() <= max {
        return line;
    }
    line.chars().take(max - 1).chain(['…']).collect()
}

/// A name for the save dialog to start with. The user has the last word.
pub fn file_name(name: &str) -> String {
    let safe: String = one_line(name, 120)
        .chars()
        .map(|letter| {
            if matches!(letter, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '-'
            } else {
                letter
            }
        })
        .collect();
    // A name with a dot in front would hide the file.
    match safe.trim_start_matches(['.', ' ']) {
        "" => "Starcast.txt".into(),
        name => name.into(),
    }
}

/// Control characters, and those that turn the direction of the text around.
fn is_hidden(letter: char) -> bool {
    letter.is_control() || matches!(letter, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_to_one_line() {
        assert_eq!(one_line("  Qwen3\n30B\t\u{202e}x\u{0}", 60), "Qwen3 30B x");
        assert_eq!(one_line("äöüäöü", 6), "äöüäöü");
        assert_eq!(one_line("äöüäöü", 5), "äöüä…");
        assert_eq!(one_line("\n", 5), "");
    }

    #[test]
    fn suggests_only_a_name() {
        assert_eq!(file_name("Chat 2026-12-27.md"), "Chat 2026-12-27.md");
        assert_eq!(file_name("../../.ssh/config"), "-..-.ssh-config");
        assert_eq!(file_name("/etc/hosts"), "-etc-hosts");
        assert_eq!(file_name("a:b\\c"), "a-b-c");
        for empty in ["", ".", "..", " \n"] {
            assert_eq!(file_name(empty), "Starcast.txt");
        }
    }
}
