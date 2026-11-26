const fs = require("fs");
const os = require("os");
const path = require("path");
const MockAdapter = require("axios-mock-adapter");
const axiosInstance = require("../src/utils/axiosInstance.js");
const {
	runSignerAdmin,
	getBeaconValidator,
	buildExitArgs,
	isKeyHeldByNoSigner,
	signWithdrawalMessagesTee,
} = require("../src/withdrawal/signWithTee.js");
const {
	CAPELLA_FORK_VERSION,
	BELLATRIX_FORK_VERSION,
	ELECTRA_FORK_VERSION,
	GENESIS_VALIDATORS_ROOT,
	makeTmpDir,
	blsKey,
	signExit,
	exitBody,
	makeFakeSignerAdmin,
} = require("./helpers/teeFixtures");

const BEACON = "http://beacon.test:5052";
const EPOCH = 138807;
const mock = new MockAdapter(axiosInstance);

const tmpDirs = [];
function tmp() {
	const dir = makeTmpDir();
	tmpDirs.push(dir);
	return dir;
}

let logSpy;
let warnSpy;
beforeEach(() => {
	logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
	warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
	mock.reset();
	logSpy.mockRestore();
	warnSpy.mockRestore();
});
afterAll(() => {
	for (const dir of tmpDirs) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function mockChain({ capella = CAPELLA_FORK_VERSION, gvr = GENESIS_VALIDATORS_ROOT } = {}) {
	mock.onGet(BEACON + "/eth/v1/config/spec").reply(200, {
		data: { BELLATRIX_FORK_VERSION, CAPELLA_FORK_VERSION: capella, CAPELLA_FORK_EPOCH: "0" },
	});
	mock.onGet(BEACON + "/eth/v1/beacon/genesis").reply(200, { data: { genesis_validators_root: gvr } });
}

function mockBeaconValidator(index, pubkey, status = "active_ongoing") {
	mock.onGet(BEACON + "/eth/v1/beacon/states/head/validators/" + index).reply(200, {
		data: { index: String(index), status, validator: { pubkey } },
	});
}

// n validators with real keys, a split that holds them, and a fake
// signer-admin that signs their exits correctly unless told otherwise.
function scenario(n = 2) {
	const dir = tmp();
	const fake = makeFakeSignerAdmin(dir);
	const splitPath = path.join(dir, "imports", "05-lido", "split.json");
	const validators = [];
	const keyToSplit = new Map();
	const behaviors = {};
	for (let i = 0; i < n; i++) {
		const key = blsKey(100 + i);
		const validatorIndex = 1700307 + i;
		validators.push({ validatorIndex, key: key.pubkey, secretKey: key.secretKey });
		keyToSplit.set(key.pubkey, { path: splitPath, t: 3 });
		behaviors[key.pubkey] = { ok: exitBody({ epoch: EPOCH, validatorIndex, signature: signExit({ secretKey: key.secretKey, epoch: EPOCH, validatorIndex }) }) };
		mockBeaconValidator(validatorIndex, key.pubkey);
	}
	fake.setBehaviors(behaviors);
	const tee = { signerAdminBin: fake.binPath, clusterFile: path.join(dir, "cluster.json"), keyToSplit };
	const kapi = validators.map(({ validatorIndex, key }) => ({ validatorIndex, key }));
	return { dir, fake, tee, validators, kapi, splitPath, behaviors };
}

function leftoverWorkDirs() {
	return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("lido-withdrawals-tee-"));
}

describe("buildExitArgs", () => {
	test("builds the signer-admin exit command line", () => {
		expect(buildExitArgs({
			clusterFile: "/c/cluster.json",
			splitPath: "/c/imports/05-lido/split.json",
			pubkey: "0xabc",
			validatorIndex: 1700307,
			epoch: 138807,
			outPath: "/tmp/x/exit.json",
		})).toEqual([
			"exit",
			"-cluster", "/c/cluster.json",
			"-split", "/c/imports/05-lido/split.json",
			"-pubkey", "0xabc",
			"-index", "1700307",
			"-epoch", "138807",
			"-out", "/tmp/x/exit.json",
		]);
	});
});

describe("runSignerAdmin", () => {
	test("returns the output of a successful run", async () => {
		const dir = tmp();
		const fake = makeFakeSignerAdmin(dir);
		fake.setBehaviors({ "*": { ok: { a: 1 } } });
		const out = path.join(dir, "out.json");
		await expect(runSignerAdmin(fake.binPath, ["exit", "-pubkey", "0x1", "-out", out])).resolves.toContain("wrote");
		expect(JSON.parse(fs.readFileSync(out, "utf8"))).toEqual({ a: 1 });
	});

	test("fails with the tool's own message when it exits non-zero", async () => {
		const fake = makeFakeSignerAdmin(tmp());
		fake.setBehaviors({ "*": { fail: "2 partial exits verify, 3 needed; nothing written" } });
		await expect(runSignerAdmin(fake.binPath, ["exit", "-pubkey", "0x1"])).rejects.toThrow("signer-admin exited with 1. Output: 2 partial exits verify, 3 needed; nothing written");
	});

	test("fails when it takes too long", async () => {
		const fake = makeFakeSignerAdmin(tmp());
		fake.setBehaviors({ "*": { sleepMs: 5000, ok: {} } });
		await expect(runSignerAdmin(fake.binPath, ["exit", "-pubkey", "0x1", "-out", "/dev/null"], 300)).rejects.toThrow("timed out after 0.3 s");
	});

	test("passes arguments without a shell", async () => {
		const dir = tmp();
		const fake = makeFakeSignerAdmin(dir);
		fake.setBehaviors({ "*": { noFile: true } });
		await runSignerAdmin(fake.binPath, ["exit", "-pubkey", "$(touch pwned); `id`", "-out", "x"]);
		expect(fake.calls()[0]).toEqual(["exit", "-pubkey", "$(touch pwned); `id`", "-out", "x"]);
		expect(fs.existsSync(path.join(dir, "pwned"))).toBe(false);
	});
});

describe("getBeaconValidator", () => {
	test("returns the key and status in lower case", async () => {
		const key = blsKey(1).pubkey;
		mockBeaconValidator(5, "0x" + key.slice(2).toUpperCase(), "active_ongoing");
		await expect(getBeaconValidator(BEACON, 5)).resolves.toEqual({ pubkey: key, status: "active_ongoing" });
	});

	test("fails when the beacon node does not know the validator", async () => {
		mock.onGet(BEACON + "/eth/v1/beacon/states/head/validators/5").reply(404, { message: "not found" });
		await expect(getBeaconValidator(BEACON, 5)).rejects.toThrow("Failed to fetch validator 5 from the Beacon Node.");
	});

	test("fails when the response has no key", async () => {
		mock.onGet(BEACON + "/eth/v1/beacon/states/head/validators/5").reply(200, { data: { status: "active_ongoing" } });
		await expect(getBeaconValidator(BEACON, 5)).rejects.toThrow("returned no public key for validator 5");
	});
});

describe("signWithdrawalMessagesTee", () => {
	test("signs, verifies and returns every exit in the same shape as the remote signer mode", async () => {
		const s = scenario(2);
		mockChain();
		const result = await signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0);

		expect(result).toEqual(s.validators.map(({ validatorIndex, key }) => ({
			validator_index: validatorIndex,
			validator_key: key,
			signature: s.behaviors[key].ok.signature,
			fork_version: CAPELLA_FORK_VERSION,
			epoch: EPOCH,
		})));
	});

	test("runs signer-admin exit with the split of each key", async () => {
		const s = scenario(2);
		mockChain();
		await signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0);

		const calls = s.fake.calls();
		expect(calls).toHaveLength(2);
		calls.forEach((args, i) => {
			expect(args.slice(0, 12)).toEqual([
				"exit",
				"-cluster", s.tee.clusterFile,
				"-split", s.splitPath,
				"-pubkey", s.validators[i].key,
				"-index", String(s.validators[i].validatorIndex),
				"-epoch", String(EPOCH),
				"-out",
			]);
		});
	});

	test("leaves no exit files behind", async () => {
		const before = leftoverWorkDirs();
		const s = scenario(2);
		mockChain();
		await signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0);
		for (const args of s.fake.calls()) {
			expect(fs.existsSync(args[args.indexOf("-out") + 1])).toBe(false);
		}
		expect(leftoverWorkDirs()).toEqual(before);
	});

	test("matches KAPI keys to splits whatever their case", async () => {
		const s = scenario(1);
		mockChain();
		const upper = [{ ...s.kapi[0], key: "0x" + s.kapi[0].key.slice(2).toUpperCase() }];
		const result = await signWithdrawalMessagesTee(upper, EPOCH, s.tee, BEACON, 0);
		expect(result).toHaveLength(1);
		expect(result[0].validator_key).toBe(upper[0].key);
	});

	test("skips a key that is in no split, within the tolerance", async () => {
		const s = scenario(2);
		mockChain();
		const unknown = blsKey(999).pubkey;
		const result = await signWithdrawalMessagesTee([...s.kapi, { validatorIndex: 42, key: unknown }], EPOCH, s.tee, BEACON, 1);
		expect(result).toHaveLength(2);
		expect(s.fake.calls()).toHaveLength(2);
		expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Key not found in any TEE import"));
	});

	test("fails when more keys are missing than the tolerance allows", async () => {
		const s = scenario(1);
		mockChain();
		const kapi = [...s.kapi, { validatorIndex: 42, key: blsKey(998).pubkey }, { validatorIndex: 43, key: blsKey(997).pubkey }];
		await expect(signWithdrawalMessagesTee(kapi, EPOCH, s.tee, BEACON, "1"))
			.rejects.toThrow("Missing keys tolerance reached. Skipped signatures: 2/3 (Tolerance: 1)");
	});

	test("stops before signing when the beacon node has another key at that index", async () => {
		const s = scenario(1);
		mockChain();
		mockBeaconValidator(s.validators[0].validatorIndex, blsKey(555).pubkey);
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0))
			.rejects.toThrow(/KAPI says validator #1700307 is 0x.*, but the Beacon Node says it is 0x/);
		expect(s.fake.calls()).toHaveLength(0);
	});

	test("warns but signs a validator that is already exiting", async () => {
		const s = scenario(1);
		mockChain();
		mockBeaconValidator(s.validators[0].validatorIndex, s.validators[0].key, "active_exiting");
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).resolves.toHaveLength(1);
		expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("already active_exiting"));
	});

	test("fails with signer-admin's message when it cannot sign", async () => {
		const s = scenario(1);
		mockChain();
		s.fake.setBehaviors({ [s.validators[0].key]: { fail: "hoodi-2: does not hold the validator\n1 partial exits verify, 3 needed; nothing written" } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0))
			.rejects.toThrow(/Failed to sign the exit of validator #1700307 .* does not hold the validator/);
	});

	test("does not count a signer-admin failure as a missing key", async () => {
		const s = scenario(1);
		mockChain();
		s.fake.setBehaviors({ [s.validators[0].key]: { fail: "boom" } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 10)).rejects.toThrow("boom");
	});

	test("fails when signer-admin writes no exit file", async () => {
		const s = scenario(1);
		mockChain();
		s.fake.setBehaviors({ [s.validators[0].key]: { noFile: true } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow("exit file");
	});

	test("fails when the exit file is not JSON", async () => {
		const s = scenario(1);
		mockChain();
		s.fake.setBehaviors({ [s.validators[0].key]: { raw: "{ broken" } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow("cannot be read");
	});

	test("rejects an exit for another epoch", async () => {
		const s = scenario(1);
		mockChain();
		const v = s.validators[0];
		s.fake.setBehaviors({ [v.key]: { ok: exitBody({ epoch: EPOCH - 1, validatorIndex: v.validatorIndex, signature: signExit({ secretKey: v.secretKey, epoch: EPOCH - 1, validatorIndex: v.validatorIndex }) }) } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow(`expected ${EPOCH}`);
	});

	test("rejects an exit for another validator", async () => {
		const s = scenario(1);
		mockChain();
		const v = s.validators[0];
		s.fake.setBehaviors({ [v.key]: { ok: exitBody({ epoch: EPOCH, validatorIndex: 1, signature: signExit({ secretKey: v.secretKey, epoch: EPOCH, validatorIndex: 1 }) }) } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow(`expected ${v.validatorIndex}`);
	});

	test("rejects an exit signed by another key", async () => {
		const s = scenario(1);
		mockChain();
		const v = s.validators[0];
		s.fake.setBehaviors({ [v.key]: { ok: exitBody({ epoch: EPOCH, validatorIndex: v.validatorIndex, signature: signExit({ secretKey: blsKey(777).secretKey, epoch: EPOCH, validatorIndex: v.validatorIndex }) }) } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow("does not verify under");
	});

	test("rejects an exit signed with another fork version than the chain's Capella", async () => {
		const s = scenario(1);
		mockChain();
		const v = s.validators[0];
		s.fake.setBehaviors({ [v.key]: { ok: exitBody({ epoch: EPOCH, validatorIndex: v.validatorIndex, signature: signExit({ secretKey: v.secretKey, epoch: EPOCH, validatorIndex: v.validatorIndex, forkVersion: ELECTRA_FORK_VERSION }) }) } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow("does not verify under");
	});

	test("rejects exits of a cluster set up for another chain", async () => {
		const s = scenario(1);
		mockChain({ gvr: "0x" + "22".repeat(32) });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow("does not verify under");
	});

	test("rejects an exit with extra fields", async () => {
		const s = scenario(1);
		mockChain();
		const v = s.validators[0];
		const body = { ...s.behaviors[v.key].ok, extra: true };
		s.fake.setBehaviors({ [v.key]: { ok: body } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow("exactly the fields");
	});

	test("returns nothing at all when one exit fails halfway", async () => {
		const s = scenario(3);
		mockChain();
		const bad = s.validators[1];
		s.fake.setBehaviors({ ...s.behaviors, [bad.key]: { fail: "boom" } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow("#" + bad.validatorIndex);
		expect(s.fake.calls()).toHaveLength(2);
	});

	test("cleans its work folder after a failure", async () => {
		const before = leftoverWorkDirs();
		const s = scenario(1);
		mockChain();
		s.fake.setBehaviors({ [s.validators[0].key]: { fail: "boom" } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow();
		expect(leftoverWorkDirs()).toEqual(before);
	});

	test("refuses a malformed public key from KAPI before running anything", async () => {
		const s = scenario(1);
		mockChain();
		await expect(signWithdrawalMessagesTee([{ validatorIndex: 1, key: "0x1234; rm -rf /" }], EPOCH, s.tee, BEACON, 0))
			.rejects.toThrow("invalid public key from KAPI");
		expect(s.fake.calls()).toHaveLength(0);
	});

	test("refuses a malformed validator index from KAPI", async () => {
		const s = scenario(1);
		mockChain();
		await expect(signWithdrawalMessagesTee([{ validatorIndex: "1 -epoch 0", key: s.validators[0].key }], EPOCH, s.tee, BEACON, 0))
			.rejects.toThrow("must be an unsigned integer");
		expect(s.fake.calls()).toHaveLength(0);
	});

	test("refuses a malformed epoch", async () => {
		const s = scenario(1);
		mockChain();
		await expect(signWithdrawalMessagesTee(s.kapi, "-1", s.tee, BEACON, 0)).rejects.toThrow("epoch must be an unsigned integer");
	});

	test("fails when the beacon node gives no Capella version", async () => {
		const s = scenario(1);
		mock.onGet(BEACON + "/eth/v1/config/spec").reply(500);
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow("Failed to fetch capella fork info");
	});

	test("accepts an epoch given as a string by KAPI", async () => {
		const s = scenario(1);
		mockChain();
		const result = await signWithdrawalMessagesTee(s.kapi, String(EPOCH), s.tee, BEACON, 0);
		expect(result[0].epoch).toBe(String(EPOCH));
	});
});

const NOT_HELD_BY_ALL = [
	"hoodi-1: does not hold the validator",
	"hoodi-2: does not hold the validator",
	"hoodi-3: does not hold the validator",
	"hoodi-4: does not hold the validator",
	"signer-admin: 0 partial exits verify, 3 needed; nothing written",
].join("\n");

describe("isKeyHeldByNoSigner", () => {
	test("is true when every signer says it does not hold the key", () => {
		expect(isKeyHeldByNoSigner(NOT_HELD_BY_ALL, 4)).toBe(true);
	});

	test("is false when one signer failed for another reason", () => {
		const output = NOT_HELD_BY_ALL.replace("hoodi-3: does not hold the validator", "hoodi-3: dial tcp 108.131.79.73:7100: i/o timeout");
		expect(isKeyHeldByNoSigner(output, 4)).toBe(false);
	});

	test("is false when fewer signers answered than the cluster has", () => {
		const output = NOT_HELD_BY_ALL.split("\n").slice(1).join("\n");
		expect(isKeyHeldByNoSigner(output, 4)).toBe(false);
	});

	test("is false for other failures", () => {
		expect(isKeyHeldByNoSigner("2 partial exits verify, 3 needed; nothing written", 4)).toBe(false);
		expect(isKeyHeldByNoSigner("", 4)).toBe(false);
		expect(isKeyHeldByNoSigner(undefined, 4)).toBe(false);
		expect(isKeyHeldByNoSigner(NOT_HELD_BY_ALL, 0)).toBe(false);
	});
});

describe("signWithdrawalMessagesTee with TEE_THRESHOLD and TEE_SHARES", () => {
	const shareConfig = { path: "TEE_THRESHOLD/TEE_SHARES", t: 3, n: 4, shares: { "hoodi-1": 1, "hoodi-2": 2, "hoodi-3": 3, "hoodi-4": 4 } };
	const signers = ["hoodi-1", "hoodi-2", "hoodi-3", "hoodi-4"].map((name) => ({ name, label: name }));

	function configured(n) {
		const s = scenario(n);
		s.tee = { signerAdminBin: s.tee.signerAdminBin, clusterFile: s.tee.clusterFile, shareConfig, signers };
		return s;
	}

	test("signs with a split made from the configuration", async () => {
		const s = configured(2);
		mockChain();
		// The fake copies each split it gets, to look at after the run.
		const realBin = s.fake.binPath;
		const wrapper = path.join(s.dir, "wrapper");
		fs.writeFileSync(wrapper, `#!/bin/sh
for a in "$@"; do if [ "$prev" = "-split" ]; then cp "$a" "${s.dir}/seen-$(basename "$a")"; fi; prev="$a"; done
exec "${realBin}" "$@"
`, { mode: 0o755 });
		s.tee.signerAdminBin = wrapper;

		const result = await signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0);
		expect(result).toHaveLength(2);

		for (const v of s.validators) {
			const split = JSON.parse(fs.readFileSync(path.join(s.dir, `seen-split-${v.validatorIndex}.json`), "utf8"));
			expect(split).toEqual({ t: 3, n: 4, shares: shareConfig.shares, validators: [{ pubkey: v.key, commitments: [v.key, v.key, v.key] }] });
		}
	});

	test("skips a key that no signer holds, within the tolerance", async () => {
		const s = configured(2);
		mockChain();
		const missing = blsKey(4242);
		mockBeaconValidator(4242, missing.pubkey);
		s.fake.setBehaviors({ ...s.behaviors, [missing.pubkey]: { fail: NOT_HELD_BY_ALL } });
		const result = await signWithdrawalMessagesTee([...s.kapi, { validatorIndex: 4242, key: missing.pubkey }], EPOCH, s.tee, BEACON, 1);
		expect(result).toHaveLength(2);
		expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Key not held by any TEE signer"));
	});

	test("fails when more keys are missing than the tolerance allows", async () => {
		const s = configured(1);
		mockChain();
		s.fake.setBehaviors({ [s.validators[0].key]: { fail: NOT_HELD_BY_ALL } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0))
			.rejects.toThrow("Missing keys tolerance reached. Skipped signatures: 1/1 (Tolerance: 0)");
	});

	test("fails, and does not skip, when only some signers lack the key", async () => {
		const s = configured(1);
		mockChain();
		const output = NOT_HELD_BY_ALL.replace("hoodi-4: does not hold the validator", "hoodi-4: connection refused");
		s.fake.setBehaviors({ [s.validators[0].key]: { fail: output } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 5)).rejects.toThrow("connection refused");
	});

	test("still verifies the exit", async () => {
		const s = configured(1);
		mockChain();
		const v = s.validators[0];
		s.fake.setBehaviors({ [v.key]: { ok: exitBody({ epoch: EPOCH, validatorIndex: v.validatorIndex, signature: signExit({ secretKey: blsKey(31337).secretKey, epoch: EPOCH, validatorIndex: v.validatorIndex }) }) } });
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow("does not verify under");
	});

	test("still checks the key against the beacon node first", async () => {
		const s = configured(1);
		mockChain();
		mockBeaconValidator(s.validators[0].validatorIndex, blsKey(555).pubkey);
		await expect(signWithdrawalMessagesTee(s.kapi, EPOCH, s.tee, BEACON, 0)).rejects.toThrow("but the Beacon Node says");
		expect(s.fake.calls()).toHaveLength(0);
	});
});
