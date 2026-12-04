"use strict";

// The signer against AWS's Signature Version 4 test suite. Requests and expected authorization headers are
// copied verbatim from smithy-lang/smithy-typescript packages/signature-v4/src/suite.fixture.ts (the AWS
// SDK's copy of the official suite; read Dec 4 2026). The keys are AWS's published example keys.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sign, sha256Hex } = require("../lib/sigv4");

const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const date = new Date("2015-08-30T12:36:00Z");
const base = { region: "us-east-1", service: "service", credentials, date, host: "example.amazonaws.com" };
const prefix = "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ";

const cases = [
  ["get-vanilla", { method: "GET", path: "/" }, "SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"],
  [
    "get-vanilla-query-order-key-case",
    { method: "GET", path: "/", query: { Param2: "value2", Param1: "value1" } },
    "SignedHeaders=host;x-amz-date, Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500",
  ],
  ["get-vanilla-empty-query-key", { method: "GET", path: "/", query: { Param1: "value1" } }, "SignedHeaders=host;x-amz-date, Signature=a67d582fa61cc504c4bae71f336f98b97f1ea3c7a6bfe1b6e45aec72011b9aeb"],
  [
    "get-header-key-duplicate",
    { method: "GET", path: "/", headers: { "my-header1": "value2,value2,value1" } },
    "SignedHeaders=host;my-header1;x-amz-date, Signature=c9d5ea9f3f72853aea855b47ea873832890dbdd183b4468f858259531a5138ea",
  ],
  [
    "get-header-value-order",
    { method: "GET", path: "/", headers: { "my-header1": "value4,value1,value3,value2" } },
    "SignedHeaders=host;my-header1;x-amz-date, Signature=08c7e5a9acfcfeb3ab6b2185e75ce8b1deb5e634ec47601a50643f830c755c01",
  ],
  [
    "get-header-value-trim",
    { method: "GET", path: "/", headers: { "my-header1": "value1", "my-header2": '"a   b   c"' } },
    "SignedHeaders=host;my-header1;my-header2;x-amz-date, Signature=acc3ed3afb60bb290fc8d2dd0098b9911fcaa05412b367055dee359757a9c736",
  ],
  [
    "get-unreserved",
    { method: "GET", path: "/-._~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz" },
    "SignedHeaders=host;x-amz-date, Signature=07ef7494c76fa4850883e2b006601f940f8a34d404d0cfa977f52a65bbf5f24f",
  ],
  ["get-utf8", { method: "GET", path: "/ሴ" }, "SignedHeaders=host;x-amz-date, Signature=8318018e0b0f223aa2bbf98705b62bb787dc9c0e678f255a891fd03141be5d85"],
  ["post-vanilla", { method: "POST", path: "/" }, "SignedHeaders=host;x-amz-date, Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b"],
  ["post-vanilla-query", { method: "POST", path: "/", query: { Param1: "value1" } }, "SignedHeaders=host;x-amz-date, Signature=28038455d6de14eafc1f9222cf5aa6f1a96197d7deb8263271d420d138af7f11"],
  [
    "post-x-www-form-urlencoded",
    { method: "POST", path: "/", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "Param1=value1" },
    "SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a",
  ],
];

for (const [name, req, expected] of cases) {
  test(`AWS SigV4 suite: ${name}`, () => {
    const { body = "", ...rest } = req;
    const out = sign({ ...base, ...rest, payloadHash: sha256Hex(body) });
    assert.equal(out.headers.authorization, prefix + expected);
    assert.equal(out.headers["x-amz-date"], "20150830T123600Z");
  });
}

test("signing refuses to run without credentials", () => {
  assert.throws(() => sign({ ...base, credentials: { accessKeyId: "AKIDEXAMPLE" }, method: "GET", path: "/", payloadHash: sha256Hex("") }), /secret access key/);
});
