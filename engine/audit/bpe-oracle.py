"""Independent offline fixture for the supported byte-level tokenizer subset."""
import hashlib
import json
from pathlib import Path
import random

import tokenizers
from tokenizers import Tokenizer, models, pre_tokenizers

directory = Path(__file__).parent.parent / "tests" / "fixtures" / "bc2-bpe"
directory.mkdir(parents=True, exist_ok=True)
assert tokenizers.__version__ == "0.23.3"
byte_level = pre_tokenizers.ByteLevel(add_prefix_space=False, use_regex=False)
vocab = {s: i for i, s in enumerate(sorted(byte_level.alphabet()))}
merges = []


def add(word):
    encoded = byte_level.pre_tokenize_str(word)[0][0]
    for i in range(1, len(encoded)):
        left, right = encoded[:i], encoded[i]
        if left + right not in vocab:
            merges.append((left, right))
            vocab[left + right] = len(vocab)


for word in ("aa", "aaa", "aaaa", "bc", "ab", "abc", "abca", "aba", "Hello", " world", "\r\n",
             "é", "漢字", "你好", "👩‍💻", "🧪", "こんにちは", "ภาษาไทย", '":', ',"', '"field"', "true", "1234"):
    add(word)
tokenizer = Tokenizer(models.BPE(vocab=vocab, merges=merges))
tokenizer.pre_tokenizer = byte_level
artifact = tokenizer.to_str().encode()
(directory / "tokenizer.json").write_bytes(artifact)
rng = random.Random(8536)
cases = ["aaa", "aaaaaa", "abc", "aba", "abcaba", "a" * 17, "Hello world\r\n", "a\u0000b",
         "漢字 你好", "こんにちは 👩‍💻🧪", "ภาษาไทย", "é e\u0301", "אבג", "a\u200bb", "<|endoftext|>"]
cases += ["".join(rng.choices("aaabbcc 01😆漢字é你好", k=rng.randrange(1, 150))) for _ in range(64)]
large = '{"field":true,"id":1234}' * 10000
count = lambda text: len(tokenizer.encode(text).ids)
out = dict(engine="tokenizers " + tokenizers.__version__, sha256=hashlib.sha256(artifact).hexdigest(),
           samples=[[text, count(text)] for text in cases], long=count(large), repeated=count("a" * 65537))
(directory / "counts.json").write_bytes((json.dumps(out, ensure_ascii=False, indent=2) + "\n").encode())
