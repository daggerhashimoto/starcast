//! The login keychain of a Mac, through the system's own calls, because the usual wrappers replace a key
//! that is there, or drop the status of a deletion. The system lets only the app that made the item read
//! it, and asks the user about any other. Apple's newer keychain is only for apps with a signature of its
//! developer programme.

use std::ffi::{c_char, c_void};
use std::ptr;

use zeroize::{Zeroize, Zeroizing};

use super::store::{Store, StoreError};

const OK: i32 = 0;
/// `errSecDuplicateItem`
const THERE_IS_ONE: i32 = -25299;
/// `errSecItemNotFound`
const THERE_IS_NONE: i32 = -25300;

#[link(name = "Security", kind = "framework")]
unsafe extern "C" {
    fn SecKeychainFindGenericPassword(
        keychains: *const c_void,
        service_len: u32,
        service: *const c_char,
        account_len: u32,
        account: *const c_char,
        password_len: *mut u32,
        password: *mut *mut c_void,
        item: *mut *mut c_void,
    ) -> i32;
    fn SecKeychainAddGenericPassword(
        keychain: *mut c_void,
        service_len: u32,
        service: *const c_char,
        account_len: u32,
        account: *const c_char,
        password_len: u32,
        password: *const c_void,
        item: *mut *mut c_void,
    ) -> i32;
    fn SecKeychainItemDelete(item: *mut c_void) -> i32;
    fn SecKeychainItemFreeContent(attributes: *mut c_void, data: *mut c_void) -> i32;
}
#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFRelease(object: *const c_void);
}

pub struct Keychain {
    service: String,
    account: String,
}

impl Keychain {
    pub fn new(service: &str, account: &str) -> Self {
        Self {
            service: service.into(),
            account: account.into(),
        }
    }

    /// Finds the item, and with it the secret if there is a place for it.
    fn find(&self, mut secret: Option<(&mut u32, &mut *mut c_void)>, item: &mut *mut c_void) -> i32 {
        let (len, data) = match &mut secret {
            Some((len, data)) => (ptr::from_mut(*len), ptr::from_mut(*data)),
            None => (ptr::null_mut(), ptr::null_mut()),
        };
        // SAFETY: both names are given with their lengths, the rest are places of the right types to
        // write to, or null, which the call allows for each of them. No keychain means all of the user's.
        unsafe {
            SecKeychainFindGenericPassword(
                ptr::null(),
                self.service.len() as u32,
                self.service.as_ptr().cast(),
                self.account.len() as u32,
                self.account.as_ptr().cast(),
                len,
                data,
                item,
            )
        }
    }
}

/// Everything but the system's plain "there is none" means that there may be one.
fn is_there(status: i32) -> Result<bool, StoreError> {
    match status {
        OK => Ok(true),
        THERE_IS_NONE => Ok(false),
        _ => Err(StoreError::DoesNotOpen),
    }
}

fn was_added(status: i32) -> Result<bool, StoreError> {
    match status {
        OK => Ok(true),
        THERE_IS_ONE => Ok(false),
        _ => Err(StoreError::NotWritten),
    }
}

impl Store for Keychain {
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        let (mut len, mut data, mut item) = (0, ptr::null_mut(), ptr::null_mut());
        if !is_there(self.find(Some((&mut len, &mut data)), &mut item))? {
            return Ok(None);
        }
        // SAFETY: after a success the item is ours to release, and so are the `len` bytes at `data`, which
        // nobody else reads or writes. An empty secret may come without any memory.
        unsafe {
            if !item.is_null() {
                CFRelease(item);
            }
            if data.is_null() {
                return Err(StoreError::DoesNotOpen);
            }
            let bytes = std::slice::from_raw_parts_mut(data.cast::<u8>(), len as usize);
            let secret = Zeroizing::new(bytes.to_vec());
            bytes.zeroize();
            SecKeychainItemFreeContent(ptr::null_mut(), data);
            Ok(Some(secret))
        }
    }

    fn add(&self, secret: &[u8]) -> Result<bool, StoreError> {
        // SAFETY: as in `find`. The secret is copied, and no keychain means the user's own.
        was_added(unsafe {
            SecKeychainAddGenericPassword(
                ptr::null_mut(),
                self.service.len() as u32,
                self.service.as_ptr().cast(),
                self.account.len() as u32,
                self.account.as_ptr().cast(),
                secret.len() as u32,
                secret.as_ptr().cast(),
                ptr::null_mut(),
            )
        })
    }

    fn remove(&self) -> Result<(), StoreError> {
        let mut item = ptr::null_mut();
        if !is_there(self.find(None, &mut item))? {
            return Ok(());
        }
        // SAFETY: after a success the item is ours, until it is released here.
        let status = unsafe {
            let status = SecKeychainItemDelete(item);
            CFRelease(item);
            status
        };
        if status == OK {
            Ok(())
        } else {
            Err(StoreError::NotWritten)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_plain_no_means_that_there_is_no_key() {
        assert_eq!(is_there(OK), Ok(true));
        assert_eq!(is_there(THERE_IS_NONE), Ok(false));
        for status in [
            -128,   // the user pressed "Deny"
            -25291, // no keychain at all
            -25293, // a wrong password
            -25294, // the keychain file is gone
            -25295, // the keychain file is damaged
            -25307, // no login keychain
            -25308, // nobody can be asked
            -25315, // the same, for another reason
            -34018, // an entitlement is missing
            -67050, // the app is not the one that made it
            1,
        ] {
            assert_eq!(is_there(status), Err(StoreError::DoesNotOpen), "{status}");
        }
    }

    #[test]
    fn an_item_that_is_there_is_no_failure_and_no_success() {
        assert_eq!(was_added(OK), Ok(true));
        assert_eq!(was_added(THERE_IS_ONE), Ok(false));
        assert_eq!(was_added(THERE_IS_NONE), Err(StoreError::NotWritten));
        assert_eq!(was_added(-128), Err(StoreError::NotWritten));
    }

    /// Run it by hand, knowing that it writes to the login keychain and cleans up after itself:
    /// `cargo test -- --ignored login_keychain`
    #[test]
    #[ignore = "it writes to the login keychain"]
    fn the_login_keychain_keeps_a_key() {
        let keychain = Keychain::new(
            "Starcast Test",
            &format!("run.0ai.starcast.test-{}", std::process::id()),
        );
        assert_eq!(keychain.read(), Ok(None));
        assert_eq!(keychain.add(b"first"), Ok(true));
        assert_eq!(keychain.add(b"second"), Ok(false));
        assert_eq!(keychain.read().unwrap().unwrap()[..], *b"first");
        assert_eq!(keychain.remove(), Ok(()));
        assert_eq!(keychain.read(), Ok(None));
        assert_eq!(keychain.remove(), Ok(()));
    }
}
