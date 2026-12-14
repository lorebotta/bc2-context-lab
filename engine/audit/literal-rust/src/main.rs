#![forbid(unsafe_code)]
use std::io::{self, Read, Write};

// Audit process only. The parent owns both anonymous pipes. It sends one
// sorted matrix and at most sixteen batches. No network, files or host DB.
const BAD: io::ErrorKind = io::ErrorKind::InvalidData;
fn read<const N: usize>(r: &mut impl Read) -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    r.read_exact(&mut bytes)?;
    Ok(bytes)
}
fn text(r: &mut impl Read, max: usize) -> io::Result<String> {
    let size = u32::from_le_bytes(read(r)?) as usize;
    if size == 0 || size > max {
        return Err(BAD.into());
    }
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(size).map_err(|_| BAD)?;
    bytes.resize(size, 0);
    r.read_exact(&mut bytes)?;
    String::from_utf8(bytes).map_err(|_| BAD.into())
}
fn search(data: &str, ends: &[usize], query: &str) -> io::Result<Vec<u8>> {
    if query.contains('\0') || query.encode_utf16().count() > 512 {
        return Err(BAD.into());
    }
    let mut result = vec![0];
    let mut offset = 0;
    while result[0] < 50 {
        let Some(pos) = data.get(offset..).ok_or(BAD)?.find(query) else {
            break;
        };
        let id = ends.partition_point(|&end| end < offset + pos);
        offset = ends.get(id).ok_or(BAD)? + 1;
        result[0] += 1;
        result.extend((id as u32).to_le_bytes());
    }
    Ok(result)
}
fn run(mut r: impl Read, mut w: impl Write) -> io::Result<()> {
    if read::<4>(&mut r)? != *b"BC21" {
        return Err(BAD.into());
    }
    let nonce = read::<16>(&mut r)?;
    let data = text(&mut r, 128_000_000)?;
    if !data.ends_with('\0') {
        return Err(BAD.into());
    }
    let mut ends = Vec::new();
    let mut start = 0;
    for (end, _) in data.match_indices('\0') {
        if ends.len() >= 1_000_000 || end == start || end - start > 4096 {
            return Err(BAD.into());
        }
        ends.push(end);
        start = end + 1;
    }
    w.write_all(&nonce)?;
    w.flush()?;
    for turn in 0..=16 {
        let [count] = read::<1>(&mut r)?;
        if count == 0 {
            return Ok(());
        }
        if turn == 16 || count > 8 {
            return Err(BAD.into());
        }
        let mut output = vec![count];
        for _ in 0..count {
            let query = text(&mut r, 1536)?;
            output.extend(search(&data, &ends, &query)?);
        }
        w.write_all(&output)?;
        w.flush()?;
    }
    Err(BAD.into())
}

fn main() {
    if run(io::stdin().lock(), io::stdout().lock()).is_err() {
        std::process::exit(2);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const SESSION: [u8; 16] = [73; 16];
    fn packet(text: &[u8], queries: &[&[u8]]) -> Vec<u8> {
        let mut v = b"BC21".to_vec();
        v.extend(SESSION);
        v.extend((text.len() as u32).to_le_bytes());
        v.extend(text);
        v.push(queries.len() as u8);
        for query in queries {
            v.extend((query.len() as u32).to_le_bytes());
            v.extend(*query);
        }
        v.push(0);
        v
    }
    fn check(text: &str, queries: &[&str]) {
        let mut out = Vec::new();
        let data = packet(
            text.as_bytes(),
            &queries.iter().map(|q| q.as_bytes()).collect::<Vec<_>>(),
        );
        assert!(run(&data[..], &mut out).is_ok());
        let mut expected = SESSION.to_vec();
        expected.push(queries.len() as u8);
        for q in queries {
            let ids: Vec<_> = text
                .split_terminator('\0')
                .enumerate()
                .filter(|(_, r)| r.contains(q))
                .take(50)
                .collect();
            expected.push(ids.len() as u8);
            for (id, _) in ids {
                expected.extend((id as u32).to_le_bytes())
            }
        }
        assert_eq!(out, expected);
    }
    #[test]
    fn exact_spans_and_boundaries() {
        check("ααα\0ββ\0abc🙂🙂\0", &["α", "αβ", "🙂", "ABC", "ββ", "abc"]);
        check(&"aaaa\0".repeat(300), &["aaa", "bbbb"]);
    }
    #[test]
    fn agreement_on_seeded_unicode() {
        let mut state = 42u32;
        let mut next = || {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            state >> 16
        };
        for _ in 0..256 {
            let mut s = String::new();
            for _ in 0..(1 + next() % 128) {
                for _ in 0..(1 + next() % 40) {
                    s.push(['a', 'b', 'B', 'α', 'β', '漢', '🙂', '\u{301}'][(next() % 8) as usize]);
                }
                s.push('\0');
            }
            check(&s, &["a", "αβ", "🙂漢", "B", "bb", "é", "漢", "a\u{301}"]);
        }
    }
    #[test]
    fn rejects_bad_batches_and_truncation() {
        let ok = packet(b"x\0", &[b"x"]);
        for end in 0..ok.len() {
            assert!(run(&ok[..end], io::sink()).is_err());
        }
        let mut too_big = ok.clone();
        too_big[20..24].copy_from_slice(&u32::MAX.to_le_bytes());
        let mut wrong = ok.clone();
        wrong[0] = 0;
        for data in [
            too_big,
            wrong,
            packet(b"", &[b"x"]),
            packet(b"oops", &[b"x"]),
            packet(b"\0", &[b"x"]),
            packet(b"\xff\0", &[b"x"]),
            packet(b"x\0", &[b""]),
            packet(b"x\0", &[b"\0"]),
            packet(b"x\0", &[b"\xff"]),
            packet(b"x\0", &[&[1; 1537]]),
            packet(b"x\0", &[&b"x"[..]; 9]),
            packet(&[b'x'; 4098], &[b"x"]),
        ] {
            assert!(run(&data[..], io::sink()).is_err());
        }
    }
}
