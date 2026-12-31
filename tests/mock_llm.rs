//! Minimal zero-dependency mock of DFINITY's LLM canister
//! (w36hm-eqaaa-aaaal-qr76a-cai) for local PocketIC integration tests.
//! Compiled on the fly with `rustc --crate-type=cdylib --target=wasm32-unknown-unknown`.
#![no_std]

use core::panic::PanicInfo;

#[link(wasm_import_module = "ic0")]
unsafe extern "C" {
    fn msg_arg_data_size() -> i32;
    fn msg_arg_data_copy(dst: i32, offset: i32, size: i32);
    fn msg_reply_data_append(src: i32, size: i32);
    fn msg_reply();
    fn msg_reject(src: i32, size: i32);
    fn msg_cycles_available() -> i64;
    fn trap(src: i32, size: i32) -> !;
}

static mut REPLY: [u8; 4096] = [0; 4096];
static mut REPLY_LEN: usize = 0;
static mut REJECT: bool = false;
static mut LAST_REQ: [u8; 16384] = [0; 16384];
static mut LAST_LEN: usize = 0;
static mut CALLS: u32 = 0;
static mut MAX_CYCLES: u64 = 0;

#[panic_handler]
fn panic(_: &PanicInfo) -> ! {
    let msg = b"mock_llm panic";
    unsafe { trap(msg.as_ptr() as i32, msg.len() as i32) }
}

/// First byte 0 = reply with trailing Candid bytes; 1 = reject with trailing UTF-8.
#[unsafe(export_name = "canister_update set_reply")]
pub extern "C" fn set_reply() {
    unsafe {
        let size = msg_arg_data_size() as usize;
        let capped = size.min(4097);
        let mut buf = [0u8; 4097];
        if capped > 0 {
            msg_arg_data_copy(buf.as_mut_ptr() as i32, 0, capped as i32);
            REJECT = buf[0] != 0;
            let len = capped - 1;
            REPLY[..len].copy_from_slice(&buf[1..1 + len]);
            REPLY_LEN = len;
        }
        let empty = b"DIDL\x00\x00";
        msg_reply_data_append(empty.as_ptr() as i32, empty.len() as i32);
        msg_reply();
    }
}

#[unsafe(export_name = "canister_update v1_chat")]
pub extern "C" fn v1_chat() {
    unsafe {
        CALLS = CALLS.wrapping_add(1);
        let cycles = msg_cycles_available() as u64;
        if cycles > MAX_CYCLES {
            MAX_CYCLES = cycles;
        }
        let size = msg_arg_data_size() as usize;
        let capped = size.min(16384);
        if capped > 0 {
            msg_arg_data_copy(core::ptr::addr_of_mut!(LAST_REQ) as i32, 0, capped as i32);
        }
        LAST_LEN = capped;
        if REJECT {
            msg_reject(core::ptr::addr_of!(REPLY) as i32, REPLY_LEN as i32);
        } else {
            msg_reply_data_append(core::ptr::addr_of!(REPLY) as i32, REPLY_LEN as i32);
            msg_reply();
        }
    }
}

/// Returns [calls: u32 LE][max_cycles: u64 LE][last_request_bytes...].
#[unsafe(export_name = "canister_query stats")]
pub extern "C" fn stats() {
    unsafe {
        let mut header = [0u8; 12];
        header[0..4].copy_from_slice(&CALLS.to_le_bytes());
        header[4..12].copy_from_slice(&MAX_CYCLES.to_le_bytes());
        msg_reply_data_append(header.as_ptr() as i32, 12);
        if LAST_LEN > 0 {
            msg_reply_data_append(core::ptr::addr_of!(LAST_REQ) as i32, LAST_LEN as i32);
        }
        msg_reply();
    }
}
