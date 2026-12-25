//! wbi 签名。
//!
//! B 站在 2023 年把网页端接口的签名换成了 wbi：从 nav 取两张密钥图，
//! 用固定重排表混出一把 key，再把参数按字典序拼起来做 md5。
//! 算法一旦变动，只需要改这个文件。

use md5::{Digest, Md5};

/// B 站硬编码的 64 位重排表。
const MIXIN_KEY_ENC_TAB: [usize; 64] = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
    28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22,
    25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

#[derive(Debug, Clone)]
pub struct WbiKeys {
    img_key: String,
    sub_key: String,
    mixin_key: String,
}

impl WbiKeys {
    fn from_keys(img_key: String, sub_key: String) -> WbiKeys {
        let mixin_key = compute_mixin_key(&img_key, &sub_key);
        WbiKeys {
            img_key,
            sub_key,
            mixin_key,
        }
    }

    /// 从 nav 返回的两张密钥图 URL 里取文件名，作为两个 key。
    pub fn from_image_urls(img_url: &str, sub_url: &str) -> Option<WbiKeys> {
        let img_key = basename(img_url)?;
        let sub_key = basename(sub_url)?;
        Some(WbiKeys::from_keys(img_key, sub_key))
    }

    pub fn img_key(&self) -> &str {
        &self.img_key
    }
    pub fn sub_key(&self) -> &str {
        &self.sub_key
    }

    #[cfg(test)]
    fn mixin_key(&self) -> &str {
        &self.mixin_key
    }

    /// 返回完整的查询串，含 `wts` 与 `w_rid`，调用方直接拼到 URL 后面。
    pub fn sign(&self, params: &[(&str, String)], wts: u64) -> String {
        let mut wts_buf = [0u8; 20];
        let wts_str = fmt_u64(wts, &mut wts_buf);

        let mut all: Vec<(&str, &str)> = Vec::with_capacity(params.len() + 1);
        all.extend(params.iter().map(|(k, v)| (*k, v.as_str())));
        all.push(("wts", wts_str));
        all.sort_by(|a, b| a.0.cmp(b.0));

        // 预留原始键值 + `=`/`&` 以及末尾 `&w_rid=<32 hex>` 的空间。
        let est = all.iter().map(|(k, v)| k.len() + v.len() + 2).sum::<usize>() + 39;
        let mut out = String::with_capacity(est);
        for (i, (k, v)) in all.iter().enumerate() {
            if i > 0 {
                out.push('&');
            }
            push_encoded_uri_component(&mut out, k);
            out.push('=');
            push_encoded_uri_component(&mut out, v);
        }

        let mut hasher = Md5::new();
        hasher.update(out.as_bytes());
        hasher.update(self.mixin_key.as_bytes());
        let digest = hasher.finalize();

        const HEX: &[u8; 16] = b"0123456789abcdef";
        out.push_str("&w_rid=");
        for byte in digest {
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
        out
    }
}

fn compute_mixin_key(img_key: &str, sub_key: &str) -> String {
    if img_key.is_ascii() && sub_key.is_ascii() {
        let img = img_key.as_bytes();
        let sub = sub_key.as_bytes();
        let total = img.len() + sub.len();
        let mut out = String::with_capacity(32.min(total));
        for &i in &MIXIN_KEY_ENC_TAB {
            if i < img.len() {
                out.push(img[i] as char);
            } else if i < total {
                out.push(sub[i - img.len()] as char);
            }
            if out.len() == 32 {
                break;
            }
        }
        return out;
    }
    let chars: Vec<char> = img_key.chars().chain(sub_key.chars()).collect();
    MIXIN_KEY_ENC_TAB
        .iter()
        .filter_map(|&i| chars.get(i).copied())
        .take(32)
        .collect()
}

fn fmt_u64(mut n: u64, buf: &mut [u8; 20]) -> &str {
    let mut i = buf.len();
    if n == 0 {
        i -= 1;
        buf[i] = b'0';
    } else {
        while n > 0 {
            i -= 1;
            buf[i] = b'0' + (n % 10) as u8;
            n /= 10;
        }
    }
    // buf only contains ASCII digits.
    std::str::from_utf8(&buf[i..]).expect("ascii digits")
}

fn push_encoded_uri_component(out: &mut String, raw: &str) {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let bytes = raw.as_bytes();
    let mut start = 0;
    for (i, &byte) in bytes.iter().enumerate() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {}
            b'!' | b'\'' | b'(' | b')' | b'*' => {
                if start < i {
                    out.push_str(&raw[start..i]);
                }
                start = i + 1;
            }
            _ => {
                if start < i {
                    out.push_str(&raw[start..i]);
                }
                out.push('%');
                out.push(HEX[(byte >> 4) as usize] as char);
                out.push(HEX[(byte & 0x0f) as usize] as char);
                start = i + 1;
            }
        }
    }
    if start < bytes.len() {
        out.push_str(&raw[start..]);
    }
}

/// 与 JavaScript 的 `encodeURIComponent` 等价，并去掉 B 站要求过滤的字符（仅限 WBI 签名）。
#[cfg(test)]
pub(crate) fn encode_uri_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    push_encoded_uri_component(&mut out, raw);
    out
}

fn basename(url: &str) -> Option<String> {
    url.rsplit('/')
        .next()?
        .split('.')
        .next()
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 密钥从文件名里取() {
        let k = WbiKeys::from_image_urls(
            "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
            "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
        )
        .expect("应该能解析");
        assert_eq!(k.img_key(), "7cd084941338484aae1ad9425b84077c");
        assert_eq!(k.sub_key(), "4932caff0ff746eab6f01bf08b70ac45");
    }

    #[test]
    fn 混音键是纯重排不加字符() {
        let k = WbiKeys::from_keys(
            "7cd084941338484aae1ad9425b84077c".into(),
            "4932caff0ff746eab6f01bf08b70ac45".into(),
        );
        let mixin = k.mixin_key();
        assert_eq!(mixin.len(), 32);
        let allowed: std::collections::HashSet<char> =
            "7cd084941338484aae1ad9425b84077c4932caff0ff746eab6f01bf08b70ac45"
                .chars()
                .collect();
        assert!(mixin.chars().all(|c| allowed.contains(&c)));
    }

    #[test]
    fn 签名产物包含_wts_与_w_rid() {
        let k = WbiKeys::from_keys(
            "7cd084941338484aae1ad9425b84077c".into(),
            "4932caff0ff746eab6f01bf08b70ac45".into(),
        );
        let q = k.sign(
            &[("search_type", "video".into()), ("keyword", "晴天".into())],
            1700000000,
        );
        assert!(q.contains("w_rid="));
        assert!(q.contains("wts=1700000000"));
        assert!(q.contains("keyword=%E6%99%B4%E5%A4%A9"));
        assert!(q.starts_with("keyword="));
    }

    #[test]
    fn 签名与参考实现逐字节一致() {
        fn ref_encode(raw: &str) -> String {
            let filtered = raw.replace(['!', '\'', '(', ')', '*'], "");
            let mut out = String::with_capacity(filtered.len() * 3);
            for byte in filtered.bytes() {
                match byte {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                        out.push(byte as char)
                    }
                    _ => out.push_str(&format!("%{byte:02X}")),
                }
            }
            out
        }
        fn ref_sign(img: &str, sub: &str, params: &[(&str, String)], wts: u64) -> String {
            let raw = format!("{img}{sub}");
            let chars: Vec<char> = raw.chars().collect();
            let mixin: String = MIXIN_KEY_ENC_TAB
                .iter()
                .filter_map(|&i| chars.get(i).copied())
                .take(32)
                .collect();
            let mut all = params.to_vec();
            all.push(("wts", wts.to_string()));
            all.sort_by(|a, b| a.0.cmp(b.0));
            let query = all
                .iter()
                .map(|(k, v)| format!("{}={}", ref_encode(k), ref_encode(v)))
                .collect::<Vec<_>>()
                .join("&");
            let mut hasher = Md5::new();
            hasher.update(query.as_bytes());
            hasher.update(mixin.as_bytes());
            let w_rid = format!("{:x}", hasher.finalize());
            format!("{query}&w_rid={w_rid}")
        }

        let img = "7cd084941338484aae1ad9425b84077c";
        let sub = "4932caff0ff746eab6f01bf08b70ac45";
        let k = WbiKeys::from_keys(img.into(), sub.into());

        let cases: &[(&[(&str, String)], u64)] = &[
            (&[], 0),
            (
                &[
                    ("search_type", "video".into()),
                    ("keyword", "晴天 !'()* a&b/c~-_.".into()),
                    ("dup", "first".into()),
                    ("dup", "second".into()),
                    ("key*!", "val(1)".into()),
                ],
                1700000000,
            ),
        ];
        for (params, wts) in cases {
            assert_eq!(k.sign(params, *wts), ref_sign(img, sub, params, *wts));
        }

        // 非 ASCII key 回退路径也与参考实现一致。
        let k_unicode = WbiKeys::from_keys("甲乙丙丁".into(), "戊己庚辛".into());
        assert_eq!(
            k_unicode.sign(&[("k", "v".into())], 42),
            ref_sign("甲乙丙丁", "戊己庚辛", &[("k", "v".into())], 42)
        );
    }

    #[test]
    fn 编码过滤保留字符() {
        assert_eq!(encode_uri_component("a b&c"), "a%20b%26c");
        assert_eq!(encode_uri_component("a!b'c(d)e*f"), "abcdef");
    }
}
