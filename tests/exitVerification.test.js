const {
	toUint64,
	voluntaryExitRoot,
	computeVoluntaryExitDomain,
	computeVoluntaryExitSigningRoot,
	verifyVoluntaryExitSignature,
	validateSignedVoluntaryExit,
} = require("../src/withdrawal/exitVerification.js");
const {
	CAPELLA_FORK_VERSION,
	ELECTRA_FORK_VERSION,
	GENESIS_VALIDATORS_ROOT,
	blsKey,
	signExit,
	exitBody,
} = require("./helpers/teeFixtures");

const hex = (buffer) => Buffer.from(buffer).toString("hex");

describe("SSZ roots of a voluntary exit", () => {
	// Values computed with the Go code of the TEE signer itself
	// (signer-protocol ComputeDomain, HashTreeRoot and SigningRoot) for
	// Hoodi's Capella version, so both sides agree on what is signed.
	test("match the TEE signer's own implementation", () => {
		expect(hex(computeVoluntaryExitDomain(CAPELLA_FORK_VERSION, GENESIS_VALIDATORS_ROOT)))
			.toBe("0400000072bbc3705de0766b1ea9cfd60f0a5cc5f2dca3b942b222e8320b035b");
		expect(hex(voluntaryExitRoot(138807, 1700307)))
			.toBe("00be2f57dc8578eafe5bd4e869cfd1317b5283add8f14a7c08c5dc4e41afe343");
		expect(hex(computeVoluntaryExitSigningRoot(138807, 1700307, CAPELLA_FORK_VERSION, GENESIS_VALIDATORS_ROOT)))
			.toBe("23bce4d28129b2561475fe4cedcb79610deb9c6a0d793f503f94287d9792af50");
	});

	test("accept the epoch and index as decimal strings", () => {
		expect(hex(voluntaryExitRoot("138807", "1700307"))).toBe(hex(voluntaryExitRoot(138807, 1700307)));
	});

	test("handle the largest uint64", () => {
		expect(() => voluntaryExitRoot("18446744073709551615", 0)).not.toThrow();
		expect(() => voluntaryExitRoot("18446744073709551616", 0)).toThrow(/uint64/);
	});

	test("change with the fork version", () => {
		expect(hex(computeVoluntaryExitDomain(ELECTRA_FORK_VERSION, GENESIS_VALIDATORS_ROOT)))
			.not.toBe(hex(computeVoluntaryExitDomain(CAPELLA_FORK_VERSION, GENESIS_VALIDATORS_ROOT)));
	});

	test("refuse a fork version or root of the wrong size", () => {
		expect(() => computeVoluntaryExitDomain("0x400009", GENESIS_VALIDATORS_ROOT)).toThrow(/fork_version must be 4 bytes/);
		expect(() => computeVoluntaryExitDomain(CAPELLA_FORK_VERSION, "0x1234")).toThrow(/genesis_validators_root must be 32 bytes/);
		expect(() => computeVoluntaryExitDomain("40000910", GENESIS_VALIDATORS_ROOT)).toThrow(/0x prefixed hex/);
	});
});

describe("toUint64", () => {
	test.each([
		[0, 0n],
		["0", 0n],
		[1700307, 1700307n],
		["1700307", 1700307n],
	])("parses %p", (input, expected) => {
		expect(toUint64(input, "x")).toBe(expected);
	});

	test.each([-1, 1.5, "01", "-1", "1e3", " 1", "", null, undefined, "0x10", Number.MAX_SAFE_INTEGER + 1])("refuses %p", (input) => {
		expect(() => toUint64(input, "x")).toThrow(/x must be an unsigned integer/);
	});
});

describe("verifyVoluntaryExitSignature", () => {
	const key = blsKey(1);
	const other = blsKey(2);
	const epoch = 138807;
	const validatorIndex = 1700307;
	const signature = signExit({ secretKey: key.secretKey, epoch, validatorIndex });
	const base = { pubkey: key.pubkey, signature, epoch, validatorIndex, forkVersion: CAPELLA_FORK_VERSION, genesisValidatorsRoot: GENESIS_VALIDATORS_ROOT };

	test("matches the BLS test vector of the consensus specs", () => {
		// eth2 BLS sign test vector: private key 0x263d..., message of 32 zero bytes.
		const { bls12_381: bls } = require("@noble/curves/bls12-381");
		const { ETH2_BLS_DST } = require("../src/withdrawal/exitVerification.js");
		const pubkey = "a491d1b0ecd9bb917989f0e74f0dea0422eac4a873e5e2644f368dffb9a6e20fd6e10c1b77654d067c0618f6e5a7f79a";
		const sig = "b6ed936746e01f8ecf281f020953fbf1f01debd5657c4a383940b020b26507f6076334f91e2366c96e9ab279fb5158090352ea1c5b0c9274504f4f0e7053af24802e51e4568d164fe986834f41e55c8e850ce1f98458c0cfc9ab380b55285a55";
		expect(bls.verify(sig, new Uint8Array(32), pubkey, { DST: ETH2_BLS_DST })).toBe(true);
	});

	test("accepts a valid signature", () => {
		expect(verifyVoluntaryExitSignature(base)).toBe(true);
	});

	test("accepts upper case hex", () => {
		expect(verifyVoluntaryExitSignature({ ...base, signature: "0x" + signature.slice(2).toUpperCase(), pubkey: "0x" + key.pubkey.slice(2).toUpperCase() })).toBe(true);
	});

	test.each([
		["another validator key", { pubkey: other.pubkey }],
		["another epoch", { epoch: epoch + 1 }],
		["another validator index", { validatorIndex: validatorIndex + 1 }],
		["another fork version", { forkVersion: ELECTRA_FORK_VERSION }],
		["another genesis validators root", { genesisValidatorsRoot: "0x" + "00".repeat(32) }],
	])("rejects a signature checked against %s", (_name, change) => {
		expect(verifyVoluntaryExitSignature({ ...base, ...change })).toBe(false);
	});

	test("rejects a signature made by another key", () => {
		const forged = signExit({ secretKey: other.secretKey, epoch, validatorIndex });
		expect(verifyVoluntaryExitSignature({ ...base, signature: forged })).toBe(false);
	});

	test("rejects a signature made for the current fork instead of Capella", () => {
		const electra = signExit({ secretKey: key.secretKey, epoch, validatorIndex, forkVersion: ELECTRA_FORK_VERSION });
		expect(verifyVoluntaryExitSignature({ ...base, signature: electra })).toBe(false);
	});

	test.each([
		["too short", "0x1234"],
		["no 0x", signature.slice(2)],
		["not hex", "0x" + "zz".repeat(96)],
		["not a curve point", "0x" + "ff".repeat(96)],
		["all zeros", "0x" + "00".repeat(96)],
		["empty", ""],
		["undefined", undefined],
	])("returns false for a signature that is %s", (_name, bad) => {
		expect(verifyVoluntaryExitSignature({ ...base, signature: bad })).toBe(false);
	});

	test("throws for a malformed public key", () => {
		expect(() => verifyVoluntaryExitSignature({ ...base, pubkey: "0x1234" })).toThrow(/Invalid validator public key/);
	});

	test("returns false for a public key that is not a curve point", () => {
		expect(verifyVoluntaryExitSignature({ ...base, pubkey: "0x" + "ab".repeat(48) })).toBe(false);
	});
});

describe("validateSignedVoluntaryExit", () => {
	const key = blsKey(3);
	const epoch = 140000;
	const validatorIndex = 1700308;
	const signature = signExit({ secretKey: key.secretKey, epoch, validatorIndex });
	const expected = { pubkey: key.pubkey, epoch, validatorIndex, forkVersion: CAPELLA_FORK_VERSION, genesisValidatorsRoot: GENESIS_VALIDATORS_ROOT };
	const good = () => exitBody({ epoch, validatorIndex, signature });

	test("returns the signature of a valid exit", () => {
		expect(validateSignedVoluntaryExit(good(), expected)).toBe(signature);
	});

	test("returns the signature in lower case", () => {
		const body = good();
		body.signature = "0x" + body.signature.slice(2).toUpperCase();
		expect(validateSignedVoluntaryExit(body, expected)).toBe(signature);
	});

	test("accepts the expected epoch and index as strings", () => {
		expect(validateSignedVoluntaryExit(good(), { ...expected, epoch: String(epoch), validatorIndex: String(validatorIndex) })).toBe(signature);
	});

	test.each([null, [], "exit", 1])("rejects a body that is %p", (body) => {
		expect(() => validateSignedVoluntaryExit(body, expected)).toThrow(/not a JSON object/);
	});

	test("rejects an extra top level field", () => {
		expect(() => validateSignedVoluntaryExit({ ...good(), fork_version: CAPELLA_FORK_VERSION }, expected)).toThrow(/exactly the fields message, signature/);
	});

	test("rejects a missing signature", () => {
		const body = good();
		delete body.signature;
		expect(() => validateSignedVoluntaryExit(body, expected)).toThrow(/exactly the fields/);
	});

	test("rejects a message that is not an object", () => {
		expect(() => validateSignedVoluntaryExit({ message: "x", signature }, expected)).toThrow(/no message object/);
	});

	test("rejects an extra field in the message", () => {
		const body = good();
		body.message.pubkey = key.pubkey;
		expect(() => validateSignedVoluntaryExit(body, expected)).toThrow(/exit message must have exactly the fields epoch, validator_index/);
	});

	test("rejects another epoch", () => {
		const body = exitBody({ epoch: epoch + 1, validatorIndex, signature: signExit({ secretKey: key.secretKey, epoch: epoch + 1, validatorIndex }) });
		expect(() => validateSignedVoluntaryExit(body, expected)).toThrow(`epoch "${epoch + 1}", expected ${epoch}`);
	});

	test("rejects another validator index, even with a valid signature for it", () => {
		const body = exitBody({ epoch, validatorIndex: 1, signature: signExit({ secretKey: key.secretKey, epoch, validatorIndex: 1 }) });
		expect(() => validateSignedVoluntaryExit(body, expected)).toThrow(`validator_index "1", expected ${validatorIndex}`);
	});

	test("rejects numbers instead of strings, as the beacon API wants strings", () => {
		const body = good();
		body.message.epoch = epoch;
		expect(() => validateSignedVoluntaryExit(body, expected)).toThrow(/has epoch/);
		const body2 = good();
		body2.message.validator_index = validatorIndex;
		expect(() => validateSignedVoluntaryExit(body2, expected)).toThrow(/has validator_index/);
	});

	test("rejects a malformed epoch string", () => {
		const body = good();
		body.message.epoch = "0x10";
		expect(() => validateSignedVoluntaryExit(body, expected)).toThrow(/message.epoch must be an unsigned integer/);
	});

	test("rejects a signature that is not 96 bytes of hex", () => {
		const body = good();
		body.signature = "0x1234";
		expect(() => validateSignedVoluntaryExit(body, expected)).toThrow(/not a 96 byte hex string/);
	});

	test("rejects a signature by another key", () => {
		const body = exitBody({ epoch, validatorIndex, signature: signExit({ secretKey: blsKey(4).secretKey, epoch, validatorIndex }) });
		expect(() => validateSignedVoluntaryExit(body, expected)).toThrow(/does not verify under/);
	});

	test("rejects a signature for another chain", () => {
		const body = exitBody({ epoch, validatorIndex, signature: signExit({ secretKey: key.secretKey, epoch, validatorIndex, genesisValidatorsRoot: "0x" + "11".repeat(32) }) });
		expect(() => validateSignedVoluntaryExit(body, expected)).toThrow(/does not verify under/);
	});
});
