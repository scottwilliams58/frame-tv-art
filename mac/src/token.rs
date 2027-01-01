//! The permission token each TV hands out, kept so that it asks only once.
//!
//! The files are shared with the Python app: `samsung_tv_token_<address>.txt`, plus
//! `samsung_tv_token.txt` from older versions, which is read but never changed.

use std::fs;
use std::io::{self, Write};
use std::net::IpAddr;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

const PREFIX: &str = "samsung_tv_token";

pub struct TokenFile(PathBuf);

impl TokenFile {
    /// The file for the TV at `ip`. A new address may be a known TV that the router
    /// moved, so it starts with a copy of a saved token. If it is another TV, its
    /// refusal empties only its own file, and an empty file is not filled again.
    pub fn find(dir: &Path, ip: IpAddr) -> io::Result<Self> {
        fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
        let name = ip.to_string().replace(':', "_");
        let file = TokenFile(dir.join(format!("{PREFIX}_{name}.txt")));
        if !file.0.exists()
            && let Some(known) = newest_token(dir)
        {
            file.save(&known)?;
        }
        Ok(file)
    }

    pub fn read(&self) -> Option<String> {
        let text = fs::read_to_string(&self.0).ok()?;
        let token = text.lines().next()?.trim();
        (!token.is_empty()).then(|| token.to_string())
    }

    /// Replace the token. An empty one makes the next attempt ask for permission.
    pub fn save(&self, token: &str) -> io::Result<()> {
        let mut file =
            fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&self.0)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        file.write_all(token.as_bytes())
    }
}

fn newest_token(dir: &Path) -> Option<String> {
    let read = |path: PathBuf| TokenFile(path).read();
    // The older versions' file first: its TV may not have its own copy yet.
    read(dir.join(format!("{PREFIX}.txt"))).or_else(|| {
        let mut files: Vec<_> = fs::read_dir(dir)
            .ok()?
            .flatten()
            .filter(|f| f.file_name().to_string_lossy().starts_with(PREFIX))
            .filter_map(|f| Some((f.metadata().ok()?.modified().ok()?, f.path())))
            .collect();
        files.sort();
        files.into_iter().rev().find_map(|(_, path)| read(path))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "192.168.50.7";
    const B: &str = "192.168.50.8";

    fn find(dir: &Path, ip: &str) -> TokenFile {
        TokenFile::find(dir, ip.parse().unwrap()).unwrap()
    }

    #[test]
    fn each_tv_keeps_its_own_token() {
        let dir = tempfile::tempdir().unwrap();
        find(dir.path(), A).save("a").unwrap();
        find(dir.path(), B).save("b").unwrap();
        assert_eq!(find(dir.path(), A).read().as_deref(), Some("a"));
        assert_eq!(find(dir.path(), B).read().as_deref(), Some("b"));
    }

    #[test]
    fn a_new_address_starts_from_a_saved_token_once() {
        let dir = tempfile::tempdir().unwrap();
        find(dir.path(), A).save("a").unwrap();
        let moved = find(dir.path(), B);
        assert_eq!(moved.read().as_deref(), Some("a"));
        moved.save("").unwrap(); // refused
        assert_eq!(find(dir.path(), B).read(), None);
        assert_eq!(find(dir.path(), A).read().as_deref(), Some("a"));
    }

    #[test]
    fn the_older_shared_file_is_used_first_and_kept() {
        let dir = tempfile::tempdir().unwrap();
        find(dir.path(), A).save("a").unwrap();
        fs::write(dir.path().join("samsung_tv_token.txt"), "old").unwrap();
        let b = find(dir.path(), B);
        assert_eq!(b.read().as_deref(), Some("old"));
        b.save("b").unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("samsung_tv_token.txt")).unwrap(), "old");
    }

    #[test]
    fn token_files_are_private() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("samsung_tv_token_192.168.50.7.txt");
        fs::write(&path, "loose").unwrap();
        find(dir.path(), A).save("a").unwrap();
        assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
