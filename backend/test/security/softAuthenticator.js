"use strict";

// A software security key for the tests: answers WebAuthn registration and sign-in requests the way a real key
// (YubiKey, phone passkey) does, with an ES256 key pair from Node's crypto. The server checks its answers with the real
// @simplewebauthn/server code, so a passing test means the real verification accepted it. Test code only.

const crypto = require("crypto");

const b64url = (buf) => Buffer.from(buf).toString("base64url");

// Minimal CBOR encoder: unsigned and negative integers, byte strings, text strings, arrays and maps.
const head = (major, n) => {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
  if (n < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
};
const cbor = (value) => {
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  if (value instanceof Map) {
    const parts = [head(5, value.size)];
    for (const [k, v] of value) parts.push(cbor(k), cbor(v));
    return Buffer.concat(parts);
  }
  throw new Error(`cbor: unsupported ${typeof value}`);
};

const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
};

/**
 * A key bound to one site. `origin` is the page address the browser would report; `rpId` the site name.
 * register(options) answers navigator.credentials.create(); sign(options) answers navigator.credentials.get().
 */
const createSoftKey = ({ origin, rpId, signCount = 0, transports = ["usb"] } = {}) => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const credentialId = crypto.randomBytes(32);
  let count = signCount;
  let userHandle = null;

  const coseKey = cbor(
    new Map([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(jwk.x, "base64url")],
      [-3, Buffer.from(jwk.y, "base64url")],
    ])
  );
  const rpIdHash = (id) => crypto.createHash("sha256").update(id).digest();
  const clientData = (type, challenge, o) => Buffer.from(JSON.stringify({ type, challenge, origin: o, crossOrigin: false }));

  const register = (options, { useOrigin = origin, useRpId = rpId } = {}) => {
    userHandle = options.user && options.user.id;
    const authData = Buffer.concat([
      rpIdHash(useRpId),
      Buffer.from([0x45]), // user present, user verified, attested credential data
      u32(count),
      Buffer.alloc(16), // AAGUID
      Buffer.from([credentialId.length >> 8, credentialId.length & 0xff]),
      credentialId,
      coseKey,
    ]);
    const attestationObject = cbor(
      new Map([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ])
    );
    return {
      id: b64url(credentialId),
      rawId: b64url(credentialId),
      type: "public-key",
      response: {
        clientDataJSON: b64url(clientData("webauthn.create", options.challenge, useOrigin)),
        attestationObject: b64url(attestationObject),
        transports,
      },
      clientExtensionResults: {},
      authenticatorAttachment: "cross-platform",
    };
  };

  const sign = (options, { useOrigin = origin, useRpId = rpId, keepCount = false } = {}) => {
    if (!keepCount) count += 1;
    const authData = Buffer.concat([rpIdHash(useRpId), Buffer.from([0x05]), u32(count)]);
    const cd = clientData("webauthn.get", options.challenge, useOrigin);
    const signature = crypto.sign("sha256", Buffer.concat([authData, crypto.createHash("sha256").update(cd).digest()]), privateKey);
    return {
      id: b64url(credentialId),
      rawId: b64url(credentialId),
      type: "public-key",
      response: {
        clientDataJSON: b64url(cd),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
        userHandle: userHandle || undefined,
      },
      clientExtensionResults: {},
      authenticatorAttachment: "cross-platform",
    };
  };

  return { id: b64url(credentialId), register, sign };
};

module.exports = { createSoftKey };
