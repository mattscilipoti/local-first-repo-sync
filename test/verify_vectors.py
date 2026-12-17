"""Independent check of the test vectors: a second language and a second crypto library.

It does not import the JavaScript reference. If this and the JavaScript tests both pass, the
spec is implementable from the vectors alone. Run: python3 test/verify_vectors.py
"""
import json, struct, sys, pathlib, hashlib, base64
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidTag

root = pathlib.Path(__file__).parent.parent / "test-vectors"
v2 = json.loads((root / "v2.json").read_text())

def field(s): b = s.encode(); return struct.pack(">I", len(b)) + b
def key_info(app, project): return v2["keyLabel"].encode() + b"\0" + field(app) + field(project)
def check_info(app, project): return v2["keyCheckLabel"].encode() + b"\0" + field(app) + field(project)
def aad(app, project, dev, kcv): return bytes([2]) + kcv + field(app) + field(project) + field(dev)
def derive(secret, app, project):
    return HKDF(hashes.SHA256(), 32, v2["hkdfSalt"].encode(), key_info(app, project)).derive(secret.encode())
def derive_check(secret, app, project):
    return HKDF(hashes.SHA256(), 4, v2["hkdfSalt"].encode(), check_info(app, project)).derive(secret.encode())

MIN = 1 + 4 + 12 + 8 + 16

def open_file(secret, app, project, dev, file):
    if len(file) < 1 or file[0] in (0, 1): return "malformed", None, None
    if file[0] > 2: return "newer", None, None
    if len(file) < MIN: return "malformed", None, None
    kcv = file[1:5]
    if kcv != derive_check(secret, app, project): return "wrong-key", None, None
    try:
        payload = AESGCM(derive(secret, app, project)).decrypt(file[5:17], file[17:], aad(app, project, dev, kcv))
    except InvalidTag:
        return "damaged", None, None
    counter = int.from_bytes(payload[:8], "big")
    if counter > 2**53 - 1: return "malformed", None, None
    return "ok", counter, payload[8:]

failures = 0
def check(name, cond):
    global failures
    if not cond: failures += 1; print("FAIL", name)

for p in v2["positive"]:
    key = derive(v2["secret"], p["appId"], p["project"])
    kcv = derive_check(v2["secret"], p["appId"], p["project"])
    check(p["name"] + " key", key.hex() == p["keyHex"])
    check(p["name"] + " key check", kcv.hex() == p["keyCheckHex"])
    check(p["name"] + " key check info", check_info(p["appId"], p["project"]).hex() == p["keyCheckInfoHex"])
    check(p["name"] + " aad", aad(p["appId"], p["project"], p["deviceId"], kcv).hex() == p["additionalDataHex"])
    payload = p["counter"].to_bytes(8, "big") + bytes.fromhex(p["plaintextHex"])
    ct = AESGCM(key).encrypt(bytes.fromhex(p["ivHex"]), payload, bytes.fromhex(p["additionalDataHex"]))
    check(p["name"] + " file", (bytes([2]) + kcv + bytes.fromhex(p["ivHex"]) + ct).hex() == p["fileHex"])
    outcome, counter, plain = open_file(v2["secret"], p["appId"], p["project"], p["deviceId"], bytes.fromhex(p["fileHex"]))
    check(p["name"] + " open", outcome == "ok" and counter == p["counter"] and plain.hex() == p["plaintextHex"])

    check(p["name"] + " payload", payload.hex() == p["payloadHex"])
    # §6 Download: GitHub's base64 is wrapped in lines of 60 characters; the blob id is git's SHA-1.
    file = bytes.fromhex(p["fileHex"])
    check(p["name"] + " github content", base64.b64decode("".join(p["githubContent"].split()), validate=True) == file)
    check(p["name"] + " blob sha", hashlib.sha1(b"blob %d\0" % len(file) + file).hexdigest() == p["blobSha"])

for n in v2["negative"]:
    outcome, _, _ = open_file(n["secret"], n["appId"], n["project"], n["deviceId"], bytes.fromhex(n["fileHex"]))
    check(n["name"], outcome == n["expect"])

a, b = v2["ambiguity"]["a"], v2["ambiguity"]["b"]
for x, name in ((a, "a"), (b, "b")):
    check("ambiguity " + name, aad(x["appId"], x["project"], x["deviceId"], bytes.fromhex(x["keyCheckHex"])).hex() == x["additionalDataHex"])
check("ambiguity differs", a["additionalDataHex"] != b["additionalDataHex"])

print("FAILED" if failures else "all vectors verified independently in Python", failures or "")
sys.exit(1 if failures else 0)
