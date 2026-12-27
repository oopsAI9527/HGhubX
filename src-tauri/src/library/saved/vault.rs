use super::super::{opaque, Checked};
use super::Record;
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM},
    rand::{SecureRandom, SystemRandom},
};
use std::{
    fs,
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

const LIMIT: usize = 8 * 1024 * 1024;
const DOMAIN: &[u8] = b"HGhubX/library/v1";

fn directory(root: PathBuf, name: &str) -> Checked<PathBuf> {
    let dir = root.join(name);
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(&dir).map_err(|_| ())?;
    if !dir.symlink_metadata().map_err(|_| ())?.is_dir() {
        return Err(());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|_| ())?;
    }
    Ok(dir)
}

fn read(path: &Path, limit: usize) -> Checked<Option<Vec<u8>>> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.is_file() && m.len() <= limit as u64 => (),
        _ => return Err(()),
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(|_| ())?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() > limit {
        return Err(());
    }
    Ok(Some(bytes))
}

fn write(path: &Path, bytes: &[u8], replace: bool) -> Checked<()> {
    let tmp = path.with_extension(opaque()?);
    let mut opts = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|_| ())?;
    let result = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let result = result.and_then(|_| {
        if replace {
            fs::rename(&tmp, path)
        } else {
            fs::hard_link(&tmp, path)
        }
    });
    if !replace || result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        let _ = fs::File::open(parent).and_then(|d| d.sync_all());
    }
    result.map_err(|_| ())
}

// 本机独立随机密钥；已有密文时缺钥、认证失败均不得重建或覆盖。
fn key(app: &AppHandle, create: bool) -> Checked<LessSafeKey> {
    let dir = directory(
        app.path().app_local_data_dir().map_err(|_| ())?,
        "library-local",
    )?;
    let path = dir.join("key.v1");
    let bytes = match read(&path, 32)? {
        Some(bytes) => bytes,
        None if create => {
            let mut bytes = vec![0; 32];
            SystemRandom::new().fill(&mut bytes).map_err(|_| ())?;
            write(&path, &bytes, false)?;
            bytes
        }
        None => return Err(()),
    };
    Ok(LessSafeKey::new(
        UnboundKey::new(&AES_256_GCM, &bytes).map_err(|_| ())?,
    ))
}

pub(super) struct Vault {
    path: PathBuf,
    pub records: Vec<Record>,
}

impl Vault {
    pub fn load(app: &AppHandle) -> Checked<Self> {
        let dir = directory(app.path().app_data_dir().map_err(|_| ())?, "library")?;
        let path = dir.join("saved.v1");
        let records = match read(&path, LIMIT)? {
            None => Vec::new(),
            Some(mut data) => {
                if data.len() < 28 {
                    return Err(());
                }
                let (iv, body) = data.split_at_mut(12);
                let nonce = Nonce::try_assume_unique_for_key(iv).map_err(|_| ())?;
                let plain = key(app, false)?
                    .open_in_place(nonce, Aad::from(DOMAIN), body)
                    .map_err(|_| ())?;
                serde_json::from_slice(plain).map_err(|_| ())?
            }
        };
        Ok(Self { path, records })
    }

    pub fn commit(&self, app: &AppHandle) -> Checked<()> {
        let mut data = serde_json::to_vec(&self.records).map_err(|_| ())?;
        if data.len() + 28 > LIMIT {
            return Err(());
        }
        let mut iv = [0; 12];
        SystemRandom::new().fill(&mut iv).map_err(|_| ())?;
        key(app, !self.path.try_exists().map_err(|_| ())?)?
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(iv),
                Aad::from(DOMAIN),
                &mut data,
            )
            .map_err(|_| ())?;
        let mut output = iv.to_vec();
        output.extend(data);
        write(&self.path, &output, true)
    }
}
