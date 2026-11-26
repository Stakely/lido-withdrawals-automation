const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const axiosInstance = require("../utils/axiosInstance.js");
const { getCapellaForkInfo, getGenesisValidatorsRoot } = require("./signWithdrawalMessages");
const { PUBKEY_REGEX, toUint64, validateSignedVoluntaryExit } = require("./exitVerification");

// signer-admin asks the signers in turn, with 30 s for each by default, so
// four signers that time out take two minutes.
const SIGNER_ADMIN_TIMEOUT_MS = 180 * 1000;

// Statuses of a validator that has already started to exit. The exit is
// still signed, since signing it is harmless, but the operator is told.
const EXITING_STATUSES = ["active_exiting", "active_slashed", "exited_unslashed", "exited_slashed", "withdrawal_possible", "withdrawal_done"];

function runSignerAdmin(binPath, args, timeoutMs = SIGNER_ADMIN_TIMEOUT_MS) {
	return new Promise((resolve, reject) => {
		execFile(binPath, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
			const output = (String(stdout || "") + String(stderr || "")).trim();
			if (error) {
				const reason = error.killed ? `timed out after ${timeoutMs / 1000} s` : `exited with ${error.code}`;
				const failure = new Error(`signer-admin ${reason}. Output: ${output || "(none)"}`);
				failure.output = output;
				reject(failure);
				return;
			}
			resolve(output);
		});
	});
}

// Asks the beacon node which key holds this index, so that a wrong index
// from KAPI is caught before anything is signed.
async function getBeaconValidator(beaconNodeEndpoint, validatorIndex) {
	let response;
	try {
		response = await axiosInstance.get(beaconNodeEndpoint + "/eth/v1/beacon/states/head/validators/" + validatorIndex, {
			headers: { "Content-Type": "application/json" },
		});
	} catch (error) {
		throw new Error(`Failed to fetch validator ${validatorIndex} from the Beacon Node. ${error.message}`);
	}
	const data = response.data && response.data.data;
	if (!data || !data.validator || typeof data.validator.pubkey !== "string") {
		throw new Error(`The Beacon Node returned no public key for validator ${validatorIndex}.`);
	}
	return { pubkey: data.validator.pubkey.toLowerCase(), status: data.status };
}

// What signer-admin exit prints for a signer that has no share of the key.
const NOT_HELD_MESSAGE = "does not hold the validator";

// True when signer-admin failed because no signer of the cluster holds the
// key: one "NAME: does not hold the validator" line per signer. If even one
// signer failed for another reason (unreachable, refused, ...) it is a real
// error, not a missing key.
function isKeyHeldByNoSigner(output, signerCount) {
	if (typeof output !== "string" || signerCount < 1) {
		return false;
	}
	const perSigner = output.split("\n").filter((line) => /^[^\s:]+: /.test(line) && !line.startsWith("signer-admin"));
	const notHeld = perSigner.filter((line) => line.trim().endsWith(": " + NOT_HELD_MESSAGE));
	return notHeld.length >= signerCount && notHeld.length === perSigner.length;
}

// The split file signer-admin exit wants, made from TEE_THRESHOLD and
// TEE_SHARES. exit reads only t and the share index of each signer from it;
// the validator entry is there because the file format needs one. signer-admin
// checks each partial against the share key the signer reports and the
// combined signature against the validator key, and this tool checks the
// result again, so these values cannot produce a wrong exit unnoticed.
function writeConfiguredSplit(workDir, shareConfig, pubkey, validatorIndex) {
	const splitPath = path.join(workDir, `split-${validatorIndex}.json`);
	fs.writeFileSync(splitPath, JSON.stringify({
		t: shareConfig.t,
		n: shareConfig.n,
		shares: shareConfig.shares,
		validators: [{ pubkey, commitments: Array(shareConfig.t).fill(pubkey) }],
	}));
	return splitPath;
}

function buildExitArgs({ clusterFile, splitPath, pubkey, validatorIndex, epoch, outPath }) {
	return [
		"exit",
		"-cluster", clusterFile,
		"-split", splitPath,
		"-pubkey", pubkey,
		"-index", String(validatorIndex),
		"-epoch", String(epoch),
		"-out", outPath,
	];
}

// Signs the exit of one validator with signer-admin, then reads and checks
// the file it wrote. Returns the signature.
async function signOneExit({ tee, workDir, pubkey, splitPath, validatorIndex, epoch, forkVersion, genesisValidatorsRoot }) {
	const outPath = path.join(workDir, `exit-${validatorIndex}.json`);
	try {
		await runSignerAdmin(tee.signerAdminBin, buildExitArgs({
			clusterFile: tee.clusterFile,
			splitPath,
			pubkey,
			validatorIndex,
			epoch,
			outPath,
		}), tee.timeoutMs);

		let exit;
		try {
			exit = JSON.parse(fs.readFileSync(outPath, "utf8"));
		} catch (error) {
			throw new Error(`signer-admin finished but its exit file ${outPath} cannot be read: ${error.message}`);
		}

		return validateSignedVoluntaryExit(exit, { pubkey, epoch, validatorIndex, forkVersion, genesisValidatorsRoot });
	} finally {
		fs.rmSync(outPath, { force: true });
	}
}

// TEE mode of signWithdrawalMessages: the same input and output, but each
// exit is signed by the Lido TEE signer cluster through signer-admin, and
// verified here before it is accepted.
//
// tee: { signerAdminBin, clusterFile, keyToSplit, timeoutMs? }, from the
// startup checks.
async function signWithdrawalMessagesTee(validators, epoch, tee, beaconNodeEndpoint, missingKeysTolerance) {
	// signer-admin always signs with the voluntary exit fork version of the
	// signers' setup, which is Capella (EIP-7044). We verify each exit
	// against the Capella version the beacon node reports, so a setup made
	// for another chain fails here.
	const fork = await getCapellaForkInfo(beaconNodeEndpoint);
	const forkVersion = fork.current_version;
	console.log("Fork version: " + forkVersion);

	const genesisValidatorsRoot = await getGenesisValidatorsRoot(beaconNodeEndpoint);
	console.log("Genesis validator root: " + genesisValidatorsRoot);

	toUint64(epoch, "epoch");

	console.log("\n");
	console.log("================= [ REQUESTING TEE SIGNATURES ] =================");

	const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "lido-withdrawals-tee-"));
	let i = 0;
	let okSignatures = 0;
	let skippedSignatures = 0;
	const signatures = [];

	try {
		for (const validator of validators) {
			i++;
			const validatorIndex = validator.validatorIndex;
			console.log("Requesting TEE signature " + i + "/" + validators.length + " (Validator #" + validatorIndex + ")");

			if (!PUBKEY_REGEX.test(validator.key || "")) {
				throw new Error(`Validator #${validatorIndex} has an invalid public key from KAPI: ${validator.key}`);
			}
			toUint64(validatorIndex, `validator index of ${validator.key}`);
			const pubkey = validator.key.toLowerCase();

			const split = tee.shareConfig ? tee.shareConfig : tee.keyToSplit.get(pubkey);
			if (!split) {
				console.log("Key not found in any TEE import (split.json). (Validator #" + validatorIndex + ") Skipping...");
				skippedSignatures++;
				continue;
			}

			const onChain = await getBeaconValidator(beaconNodeEndpoint, validatorIndex);
			if (onChain.pubkey !== pubkey) {
				throw new Error(`KAPI says validator #${validatorIndex} is ${pubkey}, but the Beacon Node says it is ${onChain.pubkey}. Nothing was signed for it.`);
			}
			if (EXITING_STATUSES.includes(onChain.status)) {
				console.warn(`Warning: validator #${validatorIndex} is already ${onChain.status}. Signing its exit anyway.`);
			}

			const splitPath = tee.shareConfig
				? writeConfiguredSplit(workDir, tee.shareConfig, pubkey, validatorIndex)
				: split.path;

			let signature;
			try {
				signature = await signOneExit({
					tee,
					workDir,
					pubkey,
					splitPath,
					validatorIndex,
					epoch,
					forkVersion,
					genesisValidatorsRoot,
				});
			} catch (error) {
				// With configured shares the tool cannot know in advance which
				// keys the cluster holds, so a key no signer holds is a missing
				// key, as a key in no split is with TEE_IMPORTS_DIR.
				if (tee.shareConfig && isKeyHeldByNoSigner(error.output, (tee.signers || []).length)) {
					console.log("Key not held by any TEE signer. (Validator #" + validatorIndex + ") Skipping...");
					skippedSignatures++;
					continue;
				}
				throw new Error(`Failed to sign the exit of validator #${validatorIndex} (${pubkey}) with the TEE signer. ${error.message}`);
			}

			okSignatures++;
			console.log("Signature of validator #" + validatorIndex + " generated and verified.");

			signatures.push({
				validator_index: validatorIndex,
				validator_key: validator.key,
				signature,
				fork_version: forkVersion,
				epoch,
			});
		}
	} finally {
		fs.rmSync(workDir, { recursive: true, force: true });
	}

	if (skippedSignatures > missingKeysTolerance) {
		throw new Error("Missing keys tolerance reached. " + "Skipped signatures: " + skippedSignatures + "/" + validators.length + " (Tolerance: " + missingKeysTolerance + "). You can increase the tolerance by setting the MISSING_KEYS_TOLERANCE environment variable.");
	}

	console.log("\n");
	console.log("================= [SIGNATURES REPORT] =================");
	console.log("Requested signatures: " + i + "/" + validators.length);
	console.log("Successful signatures: " + okSignatures + "/" + validators.length);
	console.log("Skipped signatures: " + skippedSignatures + "/" + validators.length);
	console.log("Failed signatures: " + (i - okSignatures - skippedSignatures));

	return signatures;
}

module.exports = {
	SIGNER_ADMIN_TIMEOUT_MS,
	runSignerAdmin,
	getBeaconValidator,
	buildExitArgs,
	isKeyHeldByNoSigner,
	writeConfiguredSplit,
	signOneExit,
	signWithdrawalMessagesTee,
};
