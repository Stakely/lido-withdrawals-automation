const crypto = require("crypto");
const { bls12_381: bls } = require("@noble/curves/bls12-381");

// Ethereum signs with the proof of possession scheme of the BLS IETF draft.
const ETH2_BLS_DST = "BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_";

// DOMAIN_VOLUNTARY_EXIT from the consensus specs.
const DOMAIN_VOLUNTARY_EXIT = Buffer.from("04000000", "hex");

const PUBKEY_REGEX = /^0x[0-9a-fA-F]{96}$/;
const SIGNATURE_REGEX = /^0x[0-9a-fA-F]{192}$/;
const UINT64_MAX = (1n << 64n) - 1n;

function sha256(...chunks) {
	const hash = crypto.createHash("sha256");
	for (const chunk of chunks) {
		hash.update(chunk);
	}
	return hash.digest();
}

function hexToBytes(value, expectedLength, name) {
	if (typeof value !== "string" || !/^0x[0-9a-fA-F]*$/.test(value)) {
		throw new Error(`${name} must be a 0x prefixed hex string.`);
	}
	const bytes = Buffer.from(value.slice(2), "hex");
	if (bytes.length !== expectedLength) {
		throw new Error(`${name} must be ${expectedLength} bytes, got ${bytes.length}.`);
	}
	return bytes;
}

// Parses a uint64 given as a number or a decimal string, as the beacon API
// writes them.
function toUint64(value, name) {
	let parsed;
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
		parsed = BigInt(value);
	} else if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
		parsed = BigInt(value);
	} else {
		throw new Error(`${name} must be an unsigned integer, got ${JSON.stringify(value)}.`);
	}
	if (parsed > UINT64_MAX) {
		throw new Error(`${name} does not fit in a uint64.`);
	}
	return parsed;
}

// SSZ: a uint64 is 8 little endian bytes, right padded to a 32 byte chunk.
function uint64Chunk(value) {
	const chunk = Buffer.alloc(32);
	chunk.writeBigUInt64LE(value, 0);
	return chunk;
}

// hash_tree_root(VoluntaryExit(epoch, validator_index))
function voluntaryExitRoot(epoch, validatorIndex) {
	return sha256(
		uint64Chunk(toUint64(epoch, "epoch")),
		uint64Chunk(toUint64(validatorIndex, "validator_index")),
	);
}

// compute_domain(DOMAIN_VOLUNTARY_EXIT, fork_version, genesis_validators_root)
function computeVoluntaryExitDomain(forkVersion, genesisValidatorsRoot) {
	const version = hexToBytes(forkVersion, 4, "fork_version");
	const gvr = hexToBytes(genesisValidatorsRoot, 32, "genesis_validators_root");
	const versionChunk = Buffer.alloc(32);
	version.copy(versionChunk);
	const forkDataRoot = sha256(versionChunk, gvr);
	return Buffer.concat([DOMAIN_VOLUNTARY_EXIT, forkDataRoot.subarray(0, 28)]);
}

// compute_signing_root(VoluntaryExit(epoch, validator_index), domain)
function computeVoluntaryExitSigningRoot(epoch, validatorIndex, forkVersion, genesisValidatorsRoot) {
	const objectRoot = voluntaryExitRoot(epoch, validatorIndex);
	const domain = computeVoluntaryExitDomain(forkVersion, genesisValidatorsRoot);
	return sha256(objectRoot, domain);
}

// Checks that signature is a valid BLS signature of the voluntary exit by
// pubkey. Returns false for a signature that does not verify, and also for
// a pubkey or signature that is not a valid curve point.
function verifyVoluntaryExitSignature({ pubkey, signature, epoch, validatorIndex, forkVersion, genesisValidatorsRoot }) {
	if (!PUBKEY_REGEX.test(pubkey || "")) {
		throw new Error(`Invalid validator public key: ${pubkey}`);
	}
	if (!SIGNATURE_REGEX.test(signature || "")) {
		return false;
	}
	const signingRoot = computeVoluntaryExitSigningRoot(epoch, validatorIndex, forkVersion, genesisValidatorsRoot);
	try {
		return bls.verify(signature.slice(2), signingRoot, pubkey.slice(2), { DST: ETH2_BLS_DST });
	} catch {
		// Not a point on the curve, or not in the subgroup.
		return false;
	}
}

// Checks the body that signer-admin exit writes (the beacon API body of
// POST /eth/v1/beacon/pool/voluntary_exits) before the tool trusts it:
// exactly the expected fields, the requested epoch and validator index, and
// a signature that verifies under the validator key on this chain.
// Returns the signature, or throws with the reason.
function validateSignedVoluntaryExit(exit, expected) {
	const { pubkey, epoch, validatorIndex, forkVersion, genesisValidatorsRoot } = expected;

	if (typeof exit !== "object" || exit === null || Array.isArray(exit)) {
		throw new Error("The signed exit is not a JSON object.");
	}
	assertExactKeys(exit, ["message", "signature"], "signed exit");

	const message = exit.message;
	if (typeof message !== "object" || message === null || Array.isArray(message)) {
		throw new Error("The signed exit has no message object.");
	}
	assertExactKeys(message, ["epoch", "validator_index"], "exit message");

	if (typeof message.epoch !== "string" || toUint64(message.epoch, "message.epoch") !== toUint64(epoch, "expected epoch")) {
		throw new Error(`The exit message has epoch ${JSON.stringify(message.epoch)}, expected ${epoch}.`);
	}
	if (typeof message.validator_index !== "string" ||
		toUint64(message.validator_index, "message.validator_index") !== toUint64(validatorIndex, "expected validator index")) {
		throw new Error(`The exit message has validator_index ${JSON.stringify(message.validator_index)}, expected ${validatorIndex}.`);
	}

	if (typeof exit.signature !== "string" || !SIGNATURE_REGEX.test(exit.signature)) {
		throw new Error("The exit signature is not a 96 byte hex string.");
	}

	const valid = verifyVoluntaryExitSignature({
		pubkey,
		signature: exit.signature,
		epoch,
		validatorIndex,
		forkVersion,
		genesisValidatorsRoot,
	});
	if (!valid) {
		throw new Error(
			`The exit signature does not verify under ${pubkey} for validator ${validatorIndex}, epoch ${epoch}, ` +
			`fork version ${forkVersion} and genesis validators root ${genesisValidatorsRoot}.`
		);
	}

	return exit.signature.toLowerCase();
}

function assertExactKeys(object, keys, name) {
	const actual = Object.keys(object).sort();
	const wanted = [...keys].sort();
	if (actual.length !== wanted.length || actual.some((key, i) => key !== wanted[i])) {
		throw new Error(`The ${name} must have exactly the fields ${wanted.join(", ")}; it has ${actual.join(", ") || "none"}.`);
	}
}

module.exports = {
	ETH2_BLS_DST,
	PUBKEY_REGEX,
	SIGNATURE_REGEX,
	toUint64,
	voluntaryExitRoot,
	computeVoluntaryExitDomain,
	computeVoluntaryExitSigningRoot,
	verifyVoluntaryExitSignature,
	validateSignedVoluntaryExit,
};
