const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { PUBKEY_REGEX } = require("../withdrawal/exitVerification");

// The extended key usage that marks a client certificate of the admin role
// in the Lido TEE signer (signer-protocol AdminClientOID). Only the admin
// role may sign a voluntary exit.
const ADMIN_CLIENT_OID = "1.2.840.113556.1.8000.2554.49247.57036.45844.17649.38356.1811430.10320378.2";

// Below this, the run starts but prints a warning: the admin certificate
// lasts one day, and a long run can outlive it.
const CERT_WARNING_MS = 60 * 60 * 1000;

const SPLIT_FILE_NAME = "split.json";

const CERT_RENEWAL_HINT =
	"Issue a new one with `signer-admin issue-client-cert -role admin ...` and point client_cert and client_key " +
	"of each signer's cloud.json to it.";

function readJsonFile(filePath, label) {
	let raw;
	try {
		raw = fs.readFileSync(filePath, "utf8");
	} catch (error) {
		throw new Error(`${label} ${filePath} cannot be read: ${error.message}`);
	}
	try {
		return JSON.parse(raw);
	} catch (error) {
		throw new Error(`${label} ${filePath} is not valid JSON: ${error.message}`);
	}
}

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Paths in cluster.json are relative to it, and paths in cloud.json are
// relative to that file, as signer-admin reads them.
function resolveFrom(baseFile, filePath) {
	return path.isAbsolute(filePath) ? filePath : path.join(path.dirname(baseFile), filePath);
}

function runFile(file, args, options) {
	return new Promise((resolve) => {
		execFile(file, args, options, (error, stdout, stderr) => {
			resolve({ error, stdout: String(stdout || ""), stderr: String(stderr || "") });
		});
	});
}

// The binary exists, is an executable file, runs, and knows the exit
// subcommand. With no arguments signer-admin prints its usage and exits
// non-zero, which is what we look at.
async function checkSignerAdminBinary(binPath) {
	if (!binPath) {
		throw new Error("TEE_SIGNER_ADMIN_BIN is not set. Set it to the absolute path of the signer-admin binary.");
	}
	if (!path.isAbsolute(binPath)) {
		throw new Error(`TEE_SIGNER_ADMIN_BIN must be an absolute path, got ${binPath}.`);
	}
	let stat;
	try {
		stat = fs.statSync(binPath);
	} catch {
		throw new Error(`signer-admin not found at ${binPath} (TEE_SIGNER_ADMIN_BIN).`);
	}
	if (!stat.isFile()) {
		throw new Error(`TEE_SIGNER_ADMIN_BIN ${binPath} is not a file.`);
	}
	try {
		fs.accessSync(binPath, fs.constants.X_OK);
	} catch {
		throw new Error(`signer-admin at ${binPath} is not executable. Run: chmod +x ${binPath}`);
	}

	const { error, stdout, stderr } = await runFile(binPath, [], { timeout: 15000 });
	if (error && (error.code === "ENOENT" || error.code === "EACCES" || error.killed)) {
		throw new Error(`signer-admin at ${binPath} cannot be run: ${error.message}`);
	}
	const usage = stdout + stderr;
	if (!usage.includes("signer-admin exit ")) {
		throw new Error(`${binPath} does not look like a signer-admin with the exit command. Its output was: ${usage.trim().slice(0, 300)}`);
	}
	return binPath;
}

// Reads cluster.json and the cloud.json of each signer, and checks that
// every file they name is there.
function loadCluster(clusterFile) {
	if (!clusterFile) {
		throw new Error("TEE_CLUSTER_FILE is not set. Set it to the cluster.json that signer-admin uses.");
	}
	const cluster = readJsonFile(clusterFile, "TEE_CLUSTER_FILE");
	if (!isPlainObject(cluster) || !Array.isArray(cluster.signers) || cluster.signers.length === 0) {
		throw new Error(`${clusterFile} has no signers.`);
	}

	const seen = new Set();
	const signers = cluster.signers.map((signer, i) => {
		if (!isPlainObject(signer) || typeof signer.cloud !== "string" || typeof signer.setup !== "string" || !signer.cloud || !signer.setup) {
			throw new Error(`${clusterFile}: signer ${i + 1} needs cloud and setup.`);
		}
		const name = typeof signer.name === "string" && signer.name ? signer.name : null;
		if (name !== null) {
			if (seen.has(name)) {
				throw new Error(`${clusterFile}: signer ${name} is listed twice.`);
			}
			seen.add(name);
		}

		const label = name || `signer ${i + 1}`;
		const setupPath = resolveFrom(clusterFile, signer.setup);
		if (!fs.existsSync(setupPath)) {
			throw new Error(`${clusterFile}: the setup of ${label} (${setupPath}) does not exist.`);
		}

		const cloudPath = resolveFrom(clusterFile, signer.cloud);
		const cloud = readJsonFile(cloudPath, `The cloud.json of ${label}`);
		if (!isPlainObject(cloud)) {
			throw new Error(`${cloudPath} is not a JSON object.`);
		}
		for (const field of ["client_cert", "client_key"]) {
			if (typeof cloud[field] !== "string" || !cloud[field]) {
				throw new Error(`${cloudPath}: ${field} is not set.`);
			}
		}
		return {
			name,
			label,
			cloudPath,
			clientCert: resolveFrom(cloudPath, cloud.client_cert),
			clientKey: resolveFrom(cloudPath, cloud.client_key),
		};
	});

	return { clusterFile, signers };
}

// Checks one client certificate: it parses, its key matches, it is in its
// validity period and it carries the admin role.
function checkAdminCertificate(certPath, keyPath, now = new Date()) {
	let certPem;
	try {
		certPem = fs.readFileSync(certPath);
	} catch (error) {
		throw new Error(`Admin certificate ${certPath} cannot be read: ${error.message}`);
	}
	let cert;
	try {
		cert = new crypto.X509Certificate(certPem);
	} catch (error) {
		throw new Error(`Admin certificate ${certPath} is not a valid PEM certificate: ${error.message}`);
	}

	let keyPem;
	try {
		keyPem = fs.readFileSync(keyPath);
	} catch (error) {
		throw new Error(`Admin certificate key ${keyPath} cannot be read: ${error.message}`);
	}
	let key;
	try {
		key = crypto.createPrivateKey(keyPem);
	} catch (error) {
		throw new Error(`Admin certificate key ${keyPath} is not a valid private key: ${error.message}`);
	}
	if (!cert.checkPrivateKey(key)) {
		throw new Error(`Admin certificate ${certPath} and key ${keyPath} do not match.`);
	}

	const notBefore = new Date(cert.validFrom);
	const notAfter = new Date(cert.validTo);
	if (now < notBefore) {
		throw new Error(`Admin certificate ${certPath} is not valid until ${notBefore.toISOString()}. Check the clock of this machine.`);
	}
	if (now >= notAfter) {
		throw new Error(`Admin certificate ${certPath} expired on ${notAfter.toISOString()}. ${CERT_RENEWAL_HINT}`);
	}

	const extendedKeyUsage = Array.isArray(cert.keyUsage) ? cert.keyUsage : [];
	if (!extendedKeyUsage.includes(ADMIN_CLIENT_OID)) {
		throw new Error(
			`Certificate ${certPath} (${cert.subject.replace(/\n/g, ", ")}) is not an admin certificate: ` +
			`it lacks the admin role mark ${ADMIN_CLIENT_OID}. Only the admin role may sign an exit. ${CERT_RENEWAL_HINT}`
		);
	}

	return {
		path: certPath,
		subject: cert.subject.replace(/\n/g, ", "),
		notAfter,
		remainingMs: notAfter.getTime() - now.getTime(),
	};
}

// Finds the split.json of every import under importsDir (one folder per
// import) and maps each validator key to its split.
function loadImports(importsDir) {
	if (!importsDir) {
		throw new Error("TEE_IMPORTS_DIR is not set. Set it to the folder with one subfolder per import, each with its split.json, or set TEE_THRESHOLD and TEE_SHARES instead.");
	}
	let entries;
	try {
		entries = fs.readdirSync(importsDir, { withFileTypes: true });
	} catch (error) {
		throw new Error(`TEE_IMPORTS_DIR ${importsDir} cannot be read: ${error.message}`);
	}

	const splitPaths = [];
	if (fs.existsSync(path.join(importsDir, SPLIT_FILE_NAME))) {
		splitPaths.push(path.join(importsDir, SPLIT_FILE_NAME));
	}
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const candidate = path.join(importsDir, entry.name, SPLIT_FILE_NAME);
		if (entry.isDirectory() && fs.existsSync(candidate)) {
			splitPaths.push(candidate);
		}
	}
	if (splitPaths.length === 0) {
		throw new Error(`No ${SPLIT_FILE_NAME} found in ${importsDir} or its subfolders.`);
	}

	const keyToSplit = new Map();
	const splits = splitPaths.map((splitPath) => {
		const split = readJsonFile(splitPath, "Split file");
		if (!isPlainObject(split)) {
			throw new Error(`${splitPath} is not a JSON object.`);
		}
		const { t, n, shares, validators } = split;
		if (!Number.isInteger(t) || !Number.isInteger(n) || t < 1 || n < t) {
			throw new Error(`${splitPath}: want t and n with 1 <= t <= n.`);
		}
		if (!isPlainObject(shares) || Object.keys(shares).length !== n) {
			throw new Error(`${splitPath}: shares must name ${n} signers.`);
		}
		if (!Array.isArray(validators) || validators.length === 0) {
			throw new Error(`${splitPath}: no validators.`);
		}
		const info = { path: splitPath, t, n, signers: Object.keys(shares), keys: validators.length };
		for (const [i, validator] of validators.entries()) {
			if (!isPlainObject(validator) || !PUBKEY_REGEX.test(validator.pubkey || "")) {
				throw new Error(`${splitPath}: validator ${i + 1} has no valid pubkey.`);
			}
			const key = validator.pubkey.toLowerCase();
			if (keyToSplit.has(key)) {
				const other = keyToSplit.get(key).path;
				throw new Error(other === splitPath
					? `Validator ${key} is listed twice in ${splitPath}.`
					: `Validator ${key} is in two splits: ${other} and ${splitPath}. Keep only the one that was imported.`);
			}
			keyToSplit.set(key, info);
		}
		return info;
	});

	return { importsDir, splits, keyToSplit };
}

// Parses TEE_THRESHOLD and TEE_SHARES ("hoodi-1:1,hoodi-2:2,..."), the two
// values of a split file that signer-admin exit uses: the threshold and the
// share index of each signer. They are the same for every import of a
// cluster, so they can live in the configuration instead of the split files.
function parseShareConfig(thresholdValue, sharesValue) {
	if (thresholdValue === undefined || thresholdValue === "" || sharesValue === undefined || sharesValue === "") {
		throw new Error("TEE_THRESHOLD and TEE_SHARES go together: set both, or use TEE_IMPORTS_DIR instead.");
	}
	if (!/^[1-9][0-9]*$/.test(String(thresholdValue).trim())) {
		throw new Error(`TEE_THRESHOLD must be a positive integer, got ${JSON.stringify(thresholdValue)}.`);
	}
	const t = parseInt(thresholdValue, 10);

	const shares = {};
	const seenIndices = new Set();
	for (const part of String(sharesValue).split(",")) {
		const match = part.trim().match(/^([^:\s]+):([1-9][0-9]*)$/);
		if (!match) {
			throw new Error(`TEE_SHARES must look like hoodi-1:1,hoodi-2:2,... ; "${part.trim()}" does not.`);
		}
		const [, name, indexText] = match;
		const index = parseInt(indexText, 10);
		if (Object.prototype.hasOwnProperty.call(shares, name)) {
			throw new Error(`TEE_SHARES names ${name} twice.`);
		}
		if (seenIndices.has(index)) {
			throw new Error(`TEE_SHARES gives share index ${index} to two signers.`);
		}
		shares[name] = index;
		seenIndices.add(index);
	}

	const n = Object.keys(shares).length;
	for (let i = 1; i <= n; i++) {
		if (!seenIndices.has(i)) {
			throw new Error(`TEE_SHARES must use the share indices 1 to ${n}, one per signer; ${i} is missing.`);
		}
	}
	if (t > n) {
		throw new Error(`TEE_THRESHOLD is ${t}, but TEE_SHARES names only ${n} signers.`);
	}
	return { path: "TEE_THRESHOLD/TEE_SHARES", t, n, shares, signers: Object.keys(shares) };
}

// Each split needs t of its share holders in cluster.json, or no exit of
// its validators can be signed.
function checkSplitsAgainstCluster(splits, signers) {
	const names = signers.map((s) => s.name);
	if (names.some((name) => name === null)) {
		return ["Some signers in cluster.json have no name, so the split files could not be checked against the cluster."];
	}
	for (const split of splits) {
		const reachable = split.signers.filter((name) => names.includes(name));
		if (reachable.length < split.t) {
			throw new Error(
				`${split.path} needs ${split.t} of ${split.signers.join(", ")}, but cluster.json has only ` +
				`${reachable.length} of them (${names.join(", ")}).`
			);
		}
	}
	return [];
}

// Runs every check before the tool asks for any exit. Collects the
// problems so that the operator sees all of them at once.
// The split values come from one of two places: the split files of the
// imports (TEE_IMPORTS_DIR), which also tell which keys the cluster holds,
// or the configuration (TEE_THRESHOLD and TEE_SHARES), for a machine that
// does not keep the split files.
async function runTeeStartupChecks({ signerAdminBin, clusterFile, importsDir, threshold, shares, now = new Date() }) {
	const errors = [];
	const warnings = [];
	const result = { signerAdminBin, clusterFile, importsDir };
	const useShareConfig = (threshold !== undefined && threshold !== "") || (shares !== undefined && shares !== "");

	try {
		await checkSignerAdminBinary(signerAdminBin);
	} catch (error) {
		errors.push(error.message);
	}

	let cluster = null;
	try {
		cluster = loadCluster(clusterFile);
		result.signers = cluster.signers;
	} catch (error) {
		errors.push(error.message);
	}

	if (cluster) {
		const checked = new Map();
		result.certificates = [];
		for (const signer of cluster.signers) {
			const id = signer.clientCert + "\0" + signer.clientKey;
			if (checked.has(id)) {
				continue;
			}
			checked.set(id, true);
			try {
				const cert = checkAdminCertificate(signer.clientCert, signer.clientKey, now);
				result.certificates.push(cert);
				if (cert.remainingMs < CERT_WARNING_MS) {
					warnings.push(`Admin certificate ${cert.path} expires in ${Math.floor(cert.remainingMs / 60000)} minutes (${cert.notAfter.toISOString()}). A long run can fail halfway.`);
				}
			} catch (error) {
				errors.push(`${signer.label}: ${error.message}`);
			}
		}
	}

	let splits = null;
	if (useShareConfig && importsDir) {
		errors.push("Set either TEE_IMPORTS_DIR or TEE_THRESHOLD and TEE_SHARES, not both.");
	} else if (useShareConfig) {
		try {
			result.shareConfig = parseShareConfig(threshold, shares);
			splits = [result.shareConfig];
		} catch (error) {
			errors.push(error.message);
		}
	} else {
		try {
			const imports = loadImports(importsDir);
			result.splits = imports.splits;
			result.keyToSplit = imports.keyToSplit;
			splits = imports.splits;
		} catch (error) {
			errors.push(error.message);
		}
	}

	if (cluster && splits) {
		try {
			warnings.push(...checkSplitsAgainstCluster(splits, cluster.signers));
		} catch (error) {
			errors.push(error.message);
		}
	}

	if (errors.length > 0) {
		throw new Error("TEE startup checks failed:\n - " + errors.join("\n - "));
	}

	result.warnings = warnings;
	return result;
}

module.exports = {
	ADMIN_CLIENT_OID,
	CERT_WARNING_MS,
	checkSignerAdminBinary,
	loadCluster,
	checkAdminCertificate,
	loadImports,
	parseShareConfig,
	checkSplitsAgainstCluster,
	runTeeStartupChecks,
};
