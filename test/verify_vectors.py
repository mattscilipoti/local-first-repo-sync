"""Independent check of the test vectors: a second language and a second crypto library.

It does not import the JavaScript reference. If this and the JavaScript tests both pass, the
spec is implementable from the vectors alone. Run: python3 test/verify_vectors.py
"""
import json, struct, sys, pathlib
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidTag

root = pathlib.Path(__file__).parent.parent / "test-vectors"
v2 = json.loads((root / "v2.json").read_text())
v1 = json.loads((root / "v1-legacy.json").read_text())

def field(s): b = s.encode(); return struct.pack(">I", len(b)) + b
def key_info(app, project): return v2["keyLabel"].encode() + b"\0" + field(app) + field(project)
def aad(app, project, dev): return bytes([2]) + field(app) + field(project) + field(dev)
def derive(secret, app, project):
    return HKDF(hashes.SHA256(), 32, v2["hkdfSalt"].encode(), key_info(app, project)).derive(secret.encode())

def open_file(secret, app, project, dev, file):
    if len(file) < 1 or file[0] == 0: return "malformed", None
    if file[0] > 2: return "newer", None
    if file[0] == 1: return "legacy", None
    if len(file) < 29: return "malformed", None
    try:
        return "ok", AESGCM(derive(secret, app, project)).decrypt(file[1:13], file[13:], aad(app, project, dev))
    except InvalidTag:
        return "undecryptable", None

failures = 0
def check(name, cond):
    global failures
    if not cond: failures += 1; print("FAIL", name)

for p in v2["positive"]:
    key = derive(v2["secret"], p["appId"], p["project"])
    check(p["name"] + " key", key.hex() == p["keyHex"])
    check(p["name"] + " aad", aad(p["appId"], p["project"], p["deviceId"]).hex() == p["additionalDataHex"])
    ct = AESGCM(key).encrypt(bytes.fromhex(p["ivHex"]), bytes.fromhex(p["plaintextHex"]), bytes.fromhex(p["additionalDataHex"]))
    check(p["name"] + " file", (bytes([2]) + bytes.fromhex(p["ivHex"]) + ct).hex() == p["fileHex"])
    outcome, plain = open_file(v2["secret"], p["appId"], p["project"], p["deviceId"], bytes.fromhex(p["fileHex"]))
    check(p["name"] + " open", outcome == "ok" and plain.hex() == p["plaintextHex"])

for n in v2["negative"]:
    outcome, _ = open_file(n["secret"], n["appId"], n["project"], n["deviceId"], bytes.fromhex(n["fileHex"]))
    check(n["name"], outcome == n["expect"])

a, b = v2["ambiguity"]["a"], v2["ambiguity"]["b"]
check("ambiguity a", aad(a["appId"], a["project"], a["deviceId"]).hex() == a["additionalDataHex"])
check("ambiguity b", aad(b["appId"], b["project"], b["deviceId"]).hex() == b["additionalDataHex"])
check("ambiguity differs", a["additionalDataHex"] != b["additionalDataHex"])

f1 = bytes.fromhex(v1["fileHex"])
k1 = PBKDF2HMAC(hashes.SHA256(), 32, v1["saltLabel"].encode(), v1["iterations"]).derive(v1["secret"].encode())
check("legacy v1", AESGCM(k1).decrypt(f1[1:13], f1[13:], None).hex() == v1["plaintextHex"])

print("FAILED" if failures else "all vectors verified independently in Python", failures or "")
sys.exit(1 if failures else 0)
