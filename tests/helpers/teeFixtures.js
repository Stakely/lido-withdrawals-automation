// Test helpers for the TEE signer mode: BLS keys and real exit signatures,
// X.509 client certificates made with openssl, and a fake signer-admin
// binary that the code under test runs with execFile.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { bls12_381: bls } = require("@noble/curves/bls12-381");
const { ETH2_BLS_DST, computeVoluntaryExitSigningRoot } = require("../../src/withdrawal/exitVerification");
const { ADMIN_CLIENT_OID } = require("../../src/tee/teeStartupChecks");

// Hoodi values.
const CAPELLA_FORK_VERSION = "0x40000910";
const BELLATRIX_FORK_VERSION = "0x30000910";
const ELECTRA_FORK_VERSION = "0x60000910";
const GENESIS_VALIDATORS_ROOT = "0x212f13fc4df078b6cb7db228f1c8307566dcecf900867401a92023d7ba99cb5f";

function makeTmpDir(prefix = "lwa-tee-test-") {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// A deterministic BLS key for test number n (n >= 1).
function blsKey(n) {
	const secretKey = (BigInt(n) * 0x1234567890abcdefn + 7n).toString(16).padStart(64, "0");
	const pubkey = "0x" + Buffer.from(bls.getPublicKey(secretKey)).toString("hex");
	return { secretKey, pubkey };
}

function signExit({ secretKey, epoch, validatorIndex, forkVersion = CAPELLA_FORK_VERSION, genesisValidatorsRoot = GENESIS_VALIDATORS_ROOT }) {
	const root = computeVoluntaryExitSigningRoot(epoch, validatorIndex, forkVersion, genesisValidatorsRoot);
	return "0x" + Buffer.from(bls.sign(root, secretKey, { DST: ETH2_BLS_DST })).toString("hex");
}

// The body signer-admin exit writes.
function exitBody({ epoch, validatorIndex, signature }) {
	return {
		message: { epoch: String(epoch), validator_index: String(validatorIndex) },
		signature,
	};
}

// openssl writes a certificate and its key. role is "admin" (the admin
// role mark), "signing" (no mark) or "attest".
function makeCertificate(dir, name, { role = "admin", days = 1 } = {}) {
	const certPath = path.join(dir, `${name}.pem`);
	const keyPath = path.join(dir, `${name}-key.pem`);
	const eku = ["clientAuth"];
	if (role === "admin") {
		eku.push(ADMIN_CLIENT_OID);
	} else if (role === "attest") {
		eku.push("1.2.840.113556.1.8000.2554.49247.57036.45844.17649.38356.1811430.10320378.1");
	}
	execFileSync("openssl", [
		"req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
		"-keyout", keyPath, "-out", certPath, "-days", String(days), "-subj", `/CN=${name}`,
		"-addext", `extendedKeyUsage=${eku.join(",")}`,
	], { stdio: "ignore" });
	return { certPath, keyPath };
}

// A cluster.json with one cloud.json and one (dummy) setup per signer, all
// pointing at the same client certificate, as in the real setup.
function makeCluster(dir, { names = ["hoodi-1", "hoodi-2", "hoodi-3", "hoodi-4"], cert } = {}) {
	fs.mkdirSync(path.join(dir, "setups"), { recursive: true });
	const signers = names.map((name) => {
		fs.mkdirSync(path.join(dir, name), { recursive: true });
		fs.writeFileSync(path.join(dir, "setups", `${name}.setup`), "setup");
		fs.writeFileSync(path.join(dir, name, "cloud.json"), JSON.stringify({
			address: `${name}.example:7100`,
			client_cert: cert.certPath,
			client_key: cert.keyPath,
			attestation: {},
		}));
		return { name, cloud: `${name}/cloud.json`, setup: `setups/${name}.setup` };
	});
	const clusterFile = path.join(dir, "cluster.json");
	fs.writeFileSync(clusterFile, JSON.stringify({ signers, updates: "updates" }));
	return clusterFile;
}

function writeSplit(splitPath, pubkeys, { t = 3, names = ["hoodi-1", "hoodi-2", "hoodi-3", "hoodi-4"] } = {}) {
	fs.mkdirSync(path.dirname(splitPath), { recursive: true });
	const shares = {};
	names.forEach((name, i) => {
		shares[name] = i + 1;
	});
	fs.writeFileSync(splitPath, JSON.stringify({
		t,
		n: names.length,
		shares,
		validators: pubkeys.map((pubkey) => ({ pubkey, commitments: Array(t).fill(pubkey) })),
	}));
}

// A fake signer-admin. With no arguments it prints a usage like the real
// one and exits 2. For "exit" it logs its arguments to calls.log and does
// what behavior.json says for the -pubkey:
//   { "ok": <exit body> }          write it to -out and exit 0
//   { "fail": "message" }          print the message and exit 1
//   { "noFile": true }             exit 0 without writing -out
//   { "raw": "text" }              write this text to -out and exit 0
//   { "sleepMs": n }               wait n ms first
function makeFakeSignerAdmin(dir, { usage = "usage:\n  signer-admin exit -cluster cluster.json -pubkey 0x... -index N -epoch E -out exit.json\n" } = {}) {
	const binPath = path.join(dir, "signer-admin");
	const script = `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
if (args.length === 0) {
	process.stderr.write(${JSON.stringify(usage)});
	process.exit(2);
}
fs.appendFileSync(path.join(__dirname, "calls.log"), JSON.stringify(args) + "\\n");
const flag = (name) => args[args.indexOf(name) + 1];
let behaviors = {};
try { behaviors = JSON.parse(fs.readFileSync(path.join(__dirname, "behavior.json"), "utf8")); } catch {}
const b = behaviors[flag("-pubkey")] || behaviors["*"] || { fail: "no behavior for " + flag("-pubkey") };
const finish = () => {
	if (b.fail) { process.stderr.write(b.fail + "\\n"); process.exit(1); }
	if (b.noFile) { process.exit(0); }
	fs.writeFileSync(flag("-out"), b.raw !== undefined ? b.raw : JSON.stringify(b.ok, null, 2));
	process.stdout.write("wrote " + flag("-out") + "\\n");
};
if (b.sleepMs) { setTimeout(finish, b.sleepMs); } else { finish(); }
`;
	fs.writeFileSync(binPath, script, { mode: 0o755 });
	return {
		binPath,
		setBehaviors(behaviors) {
			fs.writeFileSync(path.join(dir, "behavior.json"), JSON.stringify(behaviors));
		},
		calls() {
			const log = path.join(dir, "calls.log");
			if (!fs.existsSync(log)) {
				return [];
			}
			return fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
		},
	};
}

module.exports = {
	CAPELLA_FORK_VERSION,
	BELLATRIX_FORK_VERSION,
	ELECTRA_FORK_VERSION,
	GENESIS_VALIDATORS_ROOT,
	makeTmpDir,
	blsKey,
	signExit,
	exitBody,
	makeCertificate,
	makeCluster,
	writeSplit,
	makeFakeSignerAdmin,
};
