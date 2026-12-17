const fs = require("fs");
const path = require("path");
const {
	CERT_WARNING_MS,
	checkSignerAdminBinary,
	loadCluster,
	checkAdminCertificate,
	loadImports,
	parseShareConfig,
	checkSplitsAgainstCluster,
	runTeeStartupChecks,
} = require("../src/tee/teeStartupChecks.js");
const { makeTmpDir, blsKey, makeCertificate, makeCluster, writeSplit, makeFakeSignerAdmin } = require("./helpers/teeFixtures");

const DAY_MS = 24 * 60 * 60 * 1000;
const tmpDirs = [];
function tmp() {
	const dir = makeTmpDir();
	tmpDirs.push(dir);
	return dir;
}
afterAll(() => {
	for (const dir of tmpDirs) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// Certificates take a moment to make, so the suite shares them.
let certDir;
let adminCert;
let signingCert;
let attestCert;
let otherAdminCert;
beforeAll(() => {
	certDir = tmp();
	adminCert = makeCertificate(certDir, "admin-client", { role: "admin" });
	signingCert = makeCertificate(certDir, "signing-client", { role: "signing" });
	attestCert = makeCertificate(certDir, "monitor", { role: "attest" });
	otherAdminCert = makeCertificate(certDir, "other-admin", { role: "admin" });
});

describe("checkSignerAdminBinary", () => {
	test("accepts a signer-admin that knows the exit command", async () => {
		const fake = makeFakeSignerAdmin(tmp());
		await expect(checkSignerAdminBinary(fake.binPath)).resolves.toBe(fake.binPath);
	});

	test("fails when TEE_SIGNER_ADMIN_BIN is not set", async () => {
		await expect(checkSignerAdminBinary(undefined)).rejects.toThrow("TEE_SIGNER_ADMIN_BIN is not set");
		await expect(checkSignerAdminBinary("")).rejects.toThrow("TEE_SIGNER_ADMIN_BIN is not set");
	});

	test("fails for a relative path", async () => {
		await expect(checkSignerAdminBinary("build/bin/signer-admin")).rejects.toThrow("must be an absolute path");
	});

	test("fails when the file does not exist", async () => {
		const missing = path.join(tmp(), "signer-admin");
		await expect(checkSignerAdminBinary(missing)).rejects.toThrow(`signer-admin not found at ${missing}`);
	});

	test("fails for a directory", async () => {
		const dir = tmp();
		await expect(checkSignerAdminBinary(dir)).rejects.toThrow("is not a file");
	});

	test("fails when the file is not executable, and says how to fix it", async () => {
		const fake = makeFakeSignerAdmin(tmp());
		fs.chmodSync(fake.binPath, 0o644);
		await expect(checkSignerAdminBinary(fake.binPath)).rejects.toThrow(`chmod +x ${fake.binPath}`);
	});

	test("fails for a program that is not signer-admin", async () => {
		const fake = makeFakeSignerAdmin(tmp(), { usage: "usage: some-other-tool [flags]\n" });
		await expect(checkSignerAdminBinary(fake.binPath)).rejects.toThrow("does not look like a signer-admin with the exit command");
	});

	test("fails for a file that cannot run", async () => {
		const bin = path.join(tmp(), "signer-admin");
		fs.writeFileSync(bin, "#!/nonexistent/interpreter\n", { mode: 0o755 });
		await expect(checkSignerAdminBinary(bin)).rejects.toThrow("cannot be run");
	});
});

describe("loadCluster", () => {
	test("reads the signers and resolves the paths as signer-admin does", () => {
		const dir = tmp();
		const clusterFile = makeCluster(dir, { cert: adminCert });
		const cluster = loadCluster(clusterFile);
		expect(cluster.signers.map((s) => s.name)).toEqual(["hoodi-1", "hoodi-2", "hoodi-3", "hoodi-4"]);
		expect(cluster.signers[0].cloudPath).toBe(path.join(dir, "hoodi-1", "cloud.json"));
		expect(cluster.signers[0].clientCert).toBe(adminCert.certPath);
		expect(cluster.signers[0].clientKey).toBe(adminCert.keyPath);
	});

	test("resolves a relative client_cert from the folder of its cloud.json", () => {
		const dir = tmp();
		const clusterFile = makeCluster(dir, { names: ["hoodi-1"], cert: adminCert });
		const cloudPath = path.join(dir, "hoodi-1", "cloud.json");
		fs.writeFileSync(cloudPath, JSON.stringify({ client_cert: "../ca/admin-client.pem", client_key: "../ca/admin-client-key.pem" }));
		const cluster = loadCluster(clusterFile);
		expect(cluster.signers[0].clientCert).toBe(path.join(dir, "ca", "admin-client.pem"));
		expect(cluster.signers[0].clientKey).toBe(path.join(dir, "ca", "admin-client-key.pem"));
	});

	test("labels a signer without a name by its position", () => {
		const dir = tmp();
		const clusterFile = makeCluster(dir, { names: ["hoodi-1"], cert: adminCert });
		fs.writeFileSync(clusterFile, JSON.stringify({ signers: [{ cloud: "hoodi-1/cloud.json", setup: "setups/hoodi-1.setup" }] }));
		const cluster = loadCluster(clusterFile);
		expect(cluster.signers[0].name).toBeNull();
		expect(cluster.signers[0].label).toBe("signer 1");
	});

	test("fails when TEE_CLUSTER_FILE is not set", () => {
		expect(() => loadCluster(undefined)).toThrow("TEE_CLUSTER_FILE is not set");
	});

	test("fails when the file does not exist", () => {
		expect(() => loadCluster(path.join(tmp(), "cluster.json"))).toThrow("cannot be read");
	});

	test("fails for invalid JSON", () => {
		const file = path.join(tmp(), "cluster.json");
		fs.writeFileSync(file, "{ not json");
		expect(() => loadCluster(file)).toThrow("is not valid JSON");
	});

	test.each([
		["no signers field", {}],
		["an empty list", { signers: [] }],
		["signers that are not a list", { signers: "hoodi-1" }],
	])("fails for %s", (_name, content) => {
		const file = path.join(tmp(), "cluster.json");
		fs.writeFileSync(file, JSON.stringify(content));
		expect(() => loadCluster(file)).toThrow("has no signers");
	});

	test("fails for a signer without cloud or setup", () => {
		const file = path.join(tmp(), "cluster.json");
		fs.writeFileSync(file, JSON.stringify({ signers: [{ name: "hoodi-1", setup: "x" }] }));
		expect(() => loadCluster(file)).toThrow("signer 1 needs cloud and setup");
	});

	test("fails for a signer listed twice", () => {
		const dir = tmp();
		const clusterFile = makeCluster(dir, { names: ["hoodi-1"], cert: adminCert });
		const entry = { name: "hoodi-1", cloud: "hoodi-1/cloud.json", setup: "setups/hoodi-1.setup" };
		fs.writeFileSync(clusterFile, JSON.stringify({ signers: [entry, entry] }));
		expect(() => loadCluster(clusterFile)).toThrow("signer hoodi-1 is listed twice");
	});

	test("fails when a setup file is missing", () => {
		const dir = tmp();
		const clusterFile = makeCluster(dir, { cert: adminCert });
		fs.rmSync(path.join(dir, "setups", "hoodi-3.setup"));
		expect(() => loadCluster(clusterFile)).toThrow("the setup of hoodi-3");
	});

	test("fails when a cloud.json is missing", () => {
		const dir = tmp();
		const clusterFile = makeCluster(dir, { cert: adminCert });
		fs.rmSync(path.join(dir, "hoodi-2", "cloud.json"));
		expect(() => loadCluster(clusterFile)).toThrow("The cloud.json of hoodi-2");
	});

	test.each(["client_cert", "client_key"])("fails when a cloud.json has no %s", (field) => {
		const dir = tmp();
		const clusterFile = makeCluster(dir, { names: ["hoodi-1"], cert: adminCert });
		const cloudPath = path.join(dir, "hoodi-1", "cloud.json");
		const cloud = JSON.parse(fs.readFileSync(cloudPath, "utf8"));
		delete cloud[field];
		fs.writeFileSync(cloudPath, JSON.stringify(cloud));
		expect(() => loadCluster(clusterFile)).toThrow(`${field} is not set`);
	});
});

describe("checkAdminCertificate", () => {
	test("accepts a valid admin certificate", () => {
		const now = new Date();
		const cert = checkAdminCertificate(adminCert.certPath, adminCert.keyPath, now);
		expect(cert.subject).toContain("CN=admin-client");
		expect(cert.notAfter.getTime()).toBeGreaterThan(now.getTime());
		expect(cert.remainingMs).toBeGreaterThan(DAY_MS - 60 * 60 * 1000);
		expect(cert.remainingMs).toBeLessThanOrEqual(DAY_MS);
	});

	test("fails for an expired certificate and says how to renew it", () => {
		const later = new Date(Date.now() + 2 * DAY_MS);
		expect(() => checkAdminCertificate(adminCert.certPath, adminCert.keyPath, later)).toThrow(/expired on .*issue-client-cert -role admin/);
	});

	test("fails for a certificate that is not valid yet", () => {
		const earlier = new Date(Date.now() - DAY_MS);
		expect(() => checkAdminCertificate(adminCert.certPath, adminCert.keyPath, earlier)).toThrow(/is not valid until .*clock/);
	});

	test("fails for a signing certificate, which may not sign an exit", () => {
		expect(() => checkAdminCertificate(signingCert.certPath, signingCert.keyPath)).toThrow(/is not an admin certificate/);
	});

	test("fails for an attest certificate", () => {
		expect(() => checkAdminCertificate(attestCert.certPath, attestCert.keyPath)).toThrow(/is not an admin certificate/);
	});

	test("fails when the key is not the certificate's", () => {
		expect(() => checkAdminCertificate(adminCert.certPath, otherAdminCert.keyPath)).toThrow("do not match");
	});

	test("fails when the certificate file is missing", () => {
		expect(() => checkAdminCertificate(path.join(certDir, "nope.pem"), adminCert.keyPath)).toThrow("cannot be read");
	});

	test("fails when the key file is missing", () => {
		expect(() => checkAdminCertificate(adminCert.certPath, path.join(certDir, "nope-key.pem"))).toThrow("key");
	});

	test("fails for a file that is not a certificate", () => {
		const bad = path.join(tmp(), "bad.pem");
		fs.writeFileSync(bad, "not a certificate");
		expect(() => checkAdminCertificate(bad, adminCert.keyPath)).toThrow("is not a valid PEM certificate");
	});

	test("fails for a key file that is not a key", () => {
		const bad = path.join(tmp(), "bad-key.pem");
		fs.writeFileSync(bad, "not a key");
		expect(() => checkAdminCertificate(adminCert.certPath, bad)).toThrow("is not a valid private key");
	});
});

describe("loadImports", () => {
	const k1 = blsKey(11).pubkey;
	const k2 = blsKey(12).pubkey;
	const k3 = blsKey(13).pubkey;

	test("maps every key to the split of its import folder", () => {
		const dir = tmp();
		writeSplit(path.join(dir, "01-initial", "split.json"), [k1]);
		writeSplit(path.join(dir, "02-lido", "split.json"), [k2, k3]);
		fs.mkdirSync(path.join(dir, "03-empty"));
		const imports = loadImports(dir);
		expect(imports.splits.map((s) => [s.path, s.keys, s.t])).toEqual([
			[path.join(dir, "01-initial", "split.json"), 1, 3],
			[path.join(dir, "02-lido", "split.json"), 2, 3],
		]);
		expect(imports.keyToSplit.get(k1).path).toBe(path.join(dir, "01-initial", "split.json"));
		expect(imports.keyToSplit.get(k3).path).toBe(path.join(dir, "02-lido", "split.json"));
		expect(imports.keyToSplit.size).toBe(3);
	});

	test("also reads a split.json directly in the folder", () => {
		const dir = tmp();
		writeSplit(path.join(dir, "split.json"), [k1]);
		expect(loadImports(dir).keyToSplit.has(k1)).toBe(true);
	});

	test("stores the keys in lower case", () => {
		const dir = tmp();
		writeSplit(path.join(dir, "a", "split.json"), ["0x" + k1.slice(2).toUpperCase()]);
		expect(loadImports(dir).keyToSplit.has(k1)).toBe(true);
	});

	test("fails when TEE_IMPORTS_DIR is not set", () => {
		expect(() => loadImports(undefined)).toThrow("TEE_IMPORTS_DIR is not set");
	});

	test("fails when the folder does not exist", () => {
		expect(() => loadImports(path.join(tmp(), "imports"))).toThrow("cannot be read");
	});

	test("fails when there is no split.json", () => {
		const dir = tmp();
		fs.mkdirSync(path.join(dir, "01-initial"));
		expect(() => loadImports(dir)).toThrow("No split.json found");
	});

	test("fails for a key in two splits", () => {
		const dir = tmp();
		writeSplit(path.join(dir, "a", "split.json"), [k1]);
		writeSplit(path.join(dir, "b", "split.json"), [k2, k1]);
		expect(() => loadImports(dir)).toThrow(/is in two splits: .*a.*split.json and .*b.*split.json/);
	});

	test("fails for a key listed twice in one split", () => {
		const dir = tmp();
		writeSplit(path.join(dir, "a", "split.json"), [k1, k1]);
		expect(() => loadImports(dir)).toThrow("is listed twice in");
	});

	test.each([
		["t of 0", { t: 0, n: 4 }, "want t and n"],
		["n below t", { t: 3, n: 2 }, "want t and n"],
		["t that is not a number", { t: "3", n: 4 }, "want t and n"],
		["fewer shares than n", { t: 3, n: 4, shares: { "hoodi-1": 1 } }, "shares must name 4 signers"],
		["no validators", { t: 3, n: 4, validators: [] }, "no validators"],
		["a bad pubkey", { t: 3, n: 4, validators: [{ pubkey: "0x1234" }] }, "validator 1 has no valid pubkey"],
	])("fails for a split with %s", (_name, override, message) => {
		const dir = tmp();
		const splitPath = path.join(dir, "a", "split.json");
		writeSplit(splitPath, [k1]);
		const split = JSON.parse(fs.readFileSync(splitPath, "utf8"));
		fs.writeFileSync(splitPath, JSON.stringify({ ...split, ...override }));
		expect(() => loadImports(dir)).toThrow(message);
	});

	test("fails for a split that is not JSON", () => {
		const dir = tmp();
		fs.mkdirSync(path.join(dir, "a"));
		fs.writeFileSync(path.join(dir, "a", "split.json"), "[");
		expect(() => loadImports(dir)).toThrow("is not valid JSON");
	});
});

describe("checkSplitsAgainstCluster", () => {
	const signers = ["hoodi-1", "hoodi-2", "hoodi-3", "hoodi-4"].map((name) => ({ name }));

	test("passes when the cluster has t of the share holders", () => {
		expect(checkSplitsAgainstCluster([{ path: "s", t: 3, signers: ["hoodi-1", "hoodi-2", "hoodi-3", "hoodi-9"] }], signers)).toEqual([]);
	});

	test("fails when the cluster has fewer than t of the share holders", () => {
		expect(() => checkSplitsAgainstCluster([{ path: "s", t: 3, signers: ["hoodi-1", "hoodi-2", "x", "y"] }], signers))
			.toThrow("s needs 3 of hoodi-1, hoodi-2, x, y, but cluster.json has only 2 of them");
	});

	test("only warns when the cluster has unnamed signers", () => {
		const warnings = checkSplitsAgainstCluster([{ path: "s", t: 3, signers: ["a"] }], [{ name: null }]);
		expect(warnings[0]).toMatch(/have no name/);
	});
});

describe("runTeeStartupChecks", () => {
	function setup({ cert = adminCert } = {}) {
		const dir = tmp();
		const fake = makeFakeSignerAdmin(dir);
		const clusterFile = makeCluster(path.join(dir, "tee-setup"), { cert });
		const importsDir = path.join(dir, "tee-setup", "imports");
		writeSplit(path.join(importsDir, "01-initial", "split.json"), [blsKey(21).pubkey, blsKey(22).pubkey]);
		writeSplit(path.join(importsDir, "05-lido", "split.json"), [blsKey(23).pubkey]);
		return { dir, signerAdminBin: fake.binPath, clusterFile, importsDir };
	}

	test("passes and returns what the signing step needs", async () => {
		const config = setup();
		const result = await runTeeStartupChecks(config);
		expect(result.signerAdminBin).toBe(config.signerAdminBin);
		expect(result.clusterFile).toBe(config.clusterFile);
		expect(result.signers).toHaveLength(4);
		expect(result.splits).toHaveLength(2);
		expect(result.keyToSplit.size).toBe(3);
		expect(result.warnings).toEqual([]);
	});

	test("checks a certificate shared by the four signers only once", async () => {
		const result = await runTeeStartupChecks(setup());
		expect(result.certificates).toHaveLength(1);
		expect(result.certificates[0].path).toBe(adminCert.certPath);
	});

	test("warns when the admin certificate expires within the hour", async () => {
		const almostExpired = new Date(Date.now() + DAY_MS - CERT_WARNING_MS / 2);
		const result = await runTeeStartupChecks({ ...setup(), now: almostExpired });
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toMatch(/expires in \d+ minutes/);
	});

	test("fails for an expired admin certificate", async () => {
		const later = new Date(Date.now() + 2 * DAY_MS);
		await expect(runTeeStartupChecks({ ...setup(), now: later })).rejects.toThrow(/hoodi-1: Admin certificate .* expired on/);
	});

	test("fails for a cluster that uses a signing certificate", async () => {
		await expect(runTeeStartupChecks(setup({ cert: signingCert }))).rejects.toThrow(/is not an admin certificate/);
	});

	test("reports every problem at once", async () => {
		const config = setup();
		const error = await runTeeStartupChecks({
			signerAdminBin: path.join(config.dir, "missing-signer-admin"),
			clusterFile: path.join(config.dir, "missing-cluster.json"),
			importsDir: path.join(config.dir, "missing-imports"),
		}).catch((e) => e);
		expect(error).toBeInstanceOf(Error);
		expect(error.message).toMatch(/^TEE startup checks failed:/);
		expect(error.message).toContain("signer-admin not found");
		expect(error.message).toContain("TEE_CLUSTER_FILE");
		expect(error.message).toContain("TEE_IMPORTS_DIR");
	});

	test("fails when nothing is configured", async () => {
		await expect(runTeeStartupChecks({})).rejects.toThrow(/TEE_SIGNER_ADMIN_BIN is not set[\s\S]*TEE_CLUSTER_FILE is not set[\s\S]*TEE_IMPORTS_DIR is not set/);
	});

	test("fails when a split cannot reach its threshold in the cluster", async () => {
		const config = setup();
		writeSplit(path.join(config.importsDir, "06-other", "split.json"), [blsKey(24).pubkey], { names: ["x-1", "x-2", "x-3", "hoodi-1"] });
		await expect(runTeeStartupChecks(config)).rejects.toThrow(/needs 3 of x-1, x-2, x-3, hoodi-1/);
	});
});

describe("parseShareConfig", () => {
	test("reads the threshold and the share index of each signer", () => {
		expect(parseShareConfig("3", "hoodi-1:1,hoodi-2:2,hoodi-3:3,hoodi-4:4")).toEqual({
			path: "TEE_THRESHOLD/TEE_SHARES",
			t: 3,
			n: 4,
			shares: { "hoodi-1": 1, "hoodi-2": 2, "hoodi-3": 3, "hoodi-4": 4 },
			signers: ["hoodi-1", "hoodi-2", "hoodi-3", "hoodi-4"],
		});
	});

	test("accepts spaces around the entries and any order of indices", () => {
		expect(parseShareConfig(" 2 ", " b:2 , a:1 ").shares).toEqual({ b: 2, a: 1 });
	});

	test.each([
		[undefined, "a:1"],
		["3", undefined],
		["", "a:1"],
		["3", ""],
	])("needs both values (%p, %p)", (t, shares) => {
		expect(() => parseShareConfig(t, shares)).toThrow("TEE_THRESHOLD and TEE_SHARES go together");
	});

	test.each(["0", "-1", "3.5", "three", "03"])("refuses the threshold %p", (t) => {
		expect(() => parseShareConfig(t, "a:1,b:2,c:3")).toThrow("TEE_THRESHOLD must be a positive integer");
	});

	test.each(["hoodi-1", "hoodi-1:0", "hoodi-1:x", "hoodi 1:1", ":1", "hoodi-1:1,,hoodi-2:2", "a:1:2"])("refuses the shares %p", (shares) => {
		expect(() => parseShareConfig("1", shares)).toThrow("TEE_SHARES must look like");
	});

	test("refuses a signer named twice", () => {
		expect(() => parseShareConfig("1", "a:1,a:2")).toThrow("names a twice");
	});

	test("refuses an index given to two signers", () => {
		expect(() => parseShareConfig("1", "a:1,b:1")).toThrow("gives share index 1 to two signers");
	});

	test("refuses indices that are not 1 to n", () => {
		expect(() => parseShareConfig("2", "a:1,b:3")).toThrow("share indices 1 to 2, one per signer; 2 is missing");
	});

	test("refuses a threshold above the number of signers", () => {
		expect(() => parseShareConfig("3", "a:1,b:2")).toThrow("TEE_THRESHOLD is 3, but TEE_SHARES names only 2 signers");
	});
});

describe("runTeeStartupChecks with TEE_THRESHOLD and TEE_SHARES", () => {
	function setup() {
		const dir = tmp();
		const fake = makeFakeSignerAdmin(dir);
		const clusterFile = makeCluster(path.join(dir, "tee-setup"), { cert: adminCert });
		return { dir, signerAdminBin: fake.binPath, clusterFile };
	}
	const shares = "hoodi-1:1,hoodi-2:2,hoodi-3:3,hoodi-4:4";

	test("passes without any split file", async () => {
		const result = await runTeeStartupChecks({ ...setup(), threshold: "3", shares });
		expect(result.shareConfig.t).toBe(3);
		expect(result.shareConfig.n).toBe(4);
		expect(result.keyToSplit).toBeUndefined();
		expect(result.warnings).toEqual([]);
	});

	test("fails when TEE_IMPORTS_DIR is also set", async () => {
		await expect(runTeeStartupChecks({ ...setup(), importsDir: "/x", threshold: "3", shares }))
			.rejects.toThrow("Set either TEE_IMPORTS_DIR or TEE_THRESHOLD and TEE_SHARES, not both.");
	});

	test("fails when only one of the two is set", async () => {
		await expect(runTeeStartupChecks({ ...setup(), threshold: "3" })).rejects.toThrow("go together");
		await expect(runTeeStartupChecks({ ...setup(), shares })).rejects.toThrow("go together");
	});

	test("fails when the cluster lacks t of the named signers", async () => {
		await expect(runTeeStartupChecks({ ...setup(), threshold: "3", shares: "hoodi-1:1,hoodi-2:2,x:3,y:4" }))
			.rejects.toThrow("needs 3 of hoodi-1, hoodi-2, x, y, but cluster.json has only 2 of them");
	});

	test("still checks the binary and the certificate", async () => {
		const config = setup();
		await expect(runTeeStartupChecks({ ...config, signerAdminBin: "/nope/signer-admin", threshold: "3", shares, now: new Date(Date.now() + 2 * DAY_MS) }))
			.rejects.toThrow(/signer-admin not found[\s\S]*expired on/);
	});
});
