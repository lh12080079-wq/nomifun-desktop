//! OS credential-store access for the WebDAV password.
//!
//! The password is never written to disk by NomiFun: on Windows it lives in
//! the Windows Credential Manager (generic credential, per-user), which is
//! the platform credential store. Other platforms currently return an
//! explicit unsupported error so the UI can ask for the password per
//! session instead of silently persisting it in plaintext.

use nomifun_common::AppError;

pub const WEBDAV_CREDENTIAL_TARGET: &str = "NomiFun/DataBackup/WebDAV";

pub fn credential_store_available() -> bool {
    cfg!(windows)
}

pub fn store_webdav_password(username: &str, password: &str) -> Result<(), AppError> {
    platform::store(WEBDAV_CREDENTIAL_TARGET, username, password)
}

pub fn read_webdav_password() -> Result<Option<String>, AppError> {
    platform::read(WEBDAV_CREDENTIAL_TARGET)
}

pub fn delete_webdav_password() -> Result<(), AppError> {
    platform::delete(WEBDAV_CREDENTIAL_TARGET)
}

#[cfg(windows)]
mod platform {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    use nomifun_common::AppError;
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::Security::Credentials::{
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredFree,
        CredReadW, CredWriteW,
    };

    fn wide(value: &str) -> Vec<u16> {
        OsStr::new(value).encode_wide().chain(Some(0)).collect()
    }

    pub fn store(target: &str, username: &str, password: &str) -> Result<(), AppError> {
        let mut target_wide = wide(target);
        let mut username_wide = wide(username);
        let password_bytes = password.as_bytes();
        let mut credential = CREDENTIALW {
            Flags: 0,
            Type: CRED_TYPE_GENERIC,
            TargetName: target_wide.as_mut_ptr(),
            Comment: ptr::null_mut(),
            LastWritten: FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            },
            CredentialBlobSize: password_bytes.len() as u32,
            CredentialBlob: password_bytes.as_ptr() as *mut u8,
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: ptr::null_mut(),
            TargetAlias: ptr::null_mut(),
            UserName: username_wide.as_mut_ptr(),
        };
        let ok = unsafe { CredWriteW(&mut credential, 0) };
        if ok == 0 {
            return Err(AppError::Internal(format!(
                "failed to store WebDAV password in Windows Credential Manager: {}",
                std::io::Error::last_os_error()
            )));
        }
        Ok(())
    }

    pub fn read(target: &str) -> Result<Option<String>, AppError> {
        let target_wide = wide(target);
        let mut credential: *mut CREDENTIALW = ptr::null_mut();
        let ok = unsafe {
            CredReadW(
                target_wide.as_ptr(),
                CRED_TYPE_GENERIC,
                0,
                &mut credential,
            )
        };
        if ok == 0 {
            // ERROR_NOT_FOUND (1168) simply means "not configured yet".
            if std::io::Error::last_os_error().raw_os_error() == Some(1168) {
                return Ok(None);
            }
            return Err(AppError::Internal(format!(
                "failed to read WebDAV password from Windows Credential Manager: {}",
                std::io::Error::last_os_error()
            )));
        }
        let password = unsafe {
            let blob = std::slice::from_raw_parts(
                (*credential).CredentialBlob,
                (*credential).CredentialBlobSize as usize,
            );
            String::from_utf8_lossy(blob).into_owned()
        };
        unsafe { CredFree(credential as *const std::ffi::c_void) };
        Ok(Some(password))
    }

    pub fn delete(target: &str) -> Result<(), AppError> {
        let target_wide = wide(target);
        let ok = unsafe { CredDeleteW(target_wide.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if ok == 0 && std::io::Error::last_os_error().raw_os_error() != Some(1168) {
            return Err(AppError::Internal(format!(
                "failed to delete WebDAV password from Windows Credential Manager: {}",
                std::io::Error::last_os_error()
            )));
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod platform {
    use nomifun_common::AppError;

    fn unsupported() -> AppError {
        AppError::BadRequest(
            "OS credential store is not available on this platform yet; \
             enter the WebDAV password per session instead of saving it"
                .into(),
        )
    }

    pub fn store(_target: &str, _username: &str, _password: &str) -> Result<(), AppError> {
        Err(unsupported())
    }

    pub fn read(_target: &str) -> Result<Option<String>, AppError> {
        Ok(None)
    }

    pub fn delete(_target: &str) -> Result<(), AppError> {
        Ok(())
    }
}
