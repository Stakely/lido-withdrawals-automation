const inquirer = require("inquirer").default;
const { percentageValidation, passwordValidation, outputFolderValidation, operatorIdValidation, urlValidation, moduleIdValidation, missingKeysToleranceValidation, booleanValidation, withdrawalsScopeValidation, signerModeValidation } = require("./src/utils/validations");
const { resolveScope, buildScopeFromSinglePair, expandScope } = require("./src/utils/scope");
const { fetchValidatorsData } = require("./src/withdrawal/fetchValidatorsData");
const { signWithdrawalMessages } = require("./src/withdrawal/signWithdrawalMessages");
const { encryptMessages } = require("./src/withdrawal/encryptMessages");
const { signWithdrawalMessagesTee } = require("./src/withdrawal/signWithTee");
const { runTeeStartupChecks } = require("./src/tee/teeStartupChecks");
const { version } = require("./package.json");

// Load environment variables from the .env file
// quiet: true avoids the dotenv startup banner polluting the CLI output
require("dotenv").config({ quiet: true });

async function main() {

	console.log("\n");
	console.info(`🚀 Lido Withdrawals Automation developed by Stakely.io - v${version}`);
	console.log("\n");
	console.info("Step 1: Checking environment variables and asking for missing values...");

	// Get values from environment variables or undefined if not present
	const env = {
		percentage: process.env.PERCENTAGE,
		kapiUrl: process.env.KAPI_URL,
		remoteSignerUrl: process.env.REMOTE_SIGNER_URL,
		password: process.env.PASSWORD,
		outputFolder: process.env.OUTPUT_FOLDER,
		operatorId: process.env.OPERATOR_ID,
		beaconNodeUrl: process.env.BEACON_NODE_URL,
		moduleId: process.env.MODULE_ID,
		withdrawalsScope: process.env.WITHDRAWALS_SCOPE,
		missingKeysTolerance: process.env.MISSING_KEYS_TOLERANCE,
		useCurrentForkVersion: process.env.USE_CURRENT_FORK_VERSION,
		signerMode: process.env.SIGNER_MODE,
	};

	// Validate environment variables
	for (const [key, value] of Object.entries(env)) {

		// If the value is undefined, skip the validation, it will be asked later
		if(value === undefined) {
			continue;
		}

		const validationFunction = {
			percentage: percentageValidation,
			kapiUrl: urlValidation,
			remoteSignerUrl: urlValidation,
			password: passwordValidation,
			outputFolder: outputFolderValidation,
			operatorId: operatorIdValidation,
			beaconNodeUrl: urlValidation,
			moduleId: moduleIdValidation,
			withdrawalsScope: withdrawalsScopeValidation,
			missingKeysTolerance: missingKeysToleranceValidation,
			useCurrentForkVersion: booleanValidation,
			signerMode: signerModeValidation,
		}[key];

		const validationResult = validationFunction(value);
		if (validationResult !== true) {
			console.error(
				"lido-withdrawals-automation failed.",
				`Error in environment variable ${key}: ${validationResult}`
			);
			process.exit(1);
		}
	}

	// SIGNER_MODE=tee signs the exits with the Lido TEE signer cluster
	// through signer-admin instead of a web3signer compatible remote signer.
	const teeMode = env.signerMode === "tee";
	let tee = null;

	if (teeMode) {
		if (env.useCurrentForkVersion === "true") {
			console.error(
				"lido-withdrawals-automation failed.",
				"USE_CURRENT_FORK_VERSION=true cannot be used with SIGNER_MODE=tee: the TEE signer always signs exits with the Capella fork version (EIP-7044)."
			);
			process.exit(1);
		}

		console.info("Signer mode: TEE. Running startup checks...");
		try {
			tee = await runTeeStartupChecks({
				signerAdminBin: process.env.TEE_SIGNER_ADMIN_BIN,
				clusterFile: process.env.TEE_CLUSTER_FILE,
				importsDir: process.env.TEE_IMPORTS_DIR,
				threshold: process.env.TEE_THRESHOLD,
				shares: process.env.TEE_SHARES,
			});
		} catch (error) {
			console.error("lido-withdrawals-automation failed.", error.message);
			process.exit(1);
		}
		printTeeSummary(tee);
	}

	// Resolve the withdrawals scope from the environment variables.
	// Returns null when there is not enough information and we must ask for a
	// single module/operator/percentage interactively.
	let scope = resolveScope({
		withdrawalsScope: env.withdrawalsScope,
		moduleId: env.moduleId,
		operatorId: env.operatorId,
		percentage: env.percentage,
	});

	// Ask for missing values
	const questions = [];

	if (!env.kapiUrl) {
		questions.push({
			type: "input",
			name: "kapiUrl",
			message: "Please enter the Kapi endpoint URL:",
			validate: urlValidation,
		});
	}

	if (!teeMode && !env.remoteSignerUrl) {
		questions.push({
			type: "input",
			name: "remoteSignerUrl",
			message: "Please enter the remote signer URL:",
			validate: urlValidation,
		});
	}

	if (!env.password) {
		questions.push({
			type: "input",
			name: "password",
			message: "Please enter a password to encrypt the withdrawal messages:",
			validate: passwordValidation,
		});
	}

	if (!env.outputFolder) {
		questions.push({
			type: "input",
			name: "outputFolder",
			message: "Please enter the path to the output folder:",
			validate: outputFolderValidation,
		});
	}

	if (!env.beaconNodeUrl) {
		questions.push({
			type: "input",
			name: "beaconNodeUrl",
			message: "Please enter the beacon node URL:",
			validate: urlValidation,
		});
	}

	// If no scope could be resolved from the environment, ask for a single
	// module/operator/percentage and build a one-pair scope from the answers.
	if (scope === null) {
		questions.push({
			type: "input",
			name: "moduleId",
			message: "Please enter the module ID:",
			validate: moduleIdValidation,
		});
		questions.push({
			type: "input",
			name: "operatorId",
			message: "Please enter the operator ID:",
			validate: operatorIdValidation,
		});
		questions.push({
			type: "input",
			name: "percentage",
			message: "Please enter the percentage of validators (1 to 100):",
			validate: percentageValidation,
		});
	}

	const answers = await inquirer.prompt(questions);

	if (scope === null) {
		scope = buildScopeFromSinglePair(answers.moduleId, answers.operatorId, answers.percentage);
	}

	// Combine environment variables and answers or default values.
	const params = {
		kapiUrl: env.kapiUrl || answers.kapiUrl,
		remoteSignerUrl: env.remoteSignerUrl || answers.remoteSignerUrl,
		password: env.password || answers.password,
		outputFolder: env.outputFolder || answers.outputFolder,
		beaconNodeUrl: env.beaconNodeUrl || answers.beaconNodeUrl,
		missingKeysTolerance: env.missingKeysTolerance || 0,
		useCurrentForkVersion: env.useCurrentForkVersion === "true",
	};

	// Expand the scope into the list of (module, operator, percent) pairs to process.
	const pairs = expandScope(scope);

	// Process every pair (fetch + sign). Signatures are accumulated and encrypted
	// once at the end, so if any pair fails the whole process aborts without
	// writing partial output.
	const allSignatures = [];
	let pairIndex = 0;

	for (const { moduleId, operatorId, percent } of pairs) {
		pairIndex++;
		console.log("\n");
		console.log(`================= [ PAIR ${pairIndex}/${pairs.length} ] =================`);
		console.log(`Module: ${moduleId}   Operator Id: ${operatorId}   Percent: ${percent}%`);

		// Get validators data from Kapi
		console.log("Step 2: Fetching validators data from Kapi...");

		const kapiJsonResponse = await fetchValidatorsData(
			params.kapiUrl, // Kapi URL
			moduleId, // Module ID
			operatorId, // Operator ID
			percent // Percentage of validators for this operator
		);

		let signatures;
		if (teeMode) {
			console.log("Step 3: Creating the withdrawal messages and signing them with the TEE signer...");

			signatures = await signWithdrawalMessagesTee(
				kapiJsonResponse.data, // Validators data (public keys)
				kapiJsonResponse.meta.clBlockSnapshot.epoch, // Epoch from Kapi
				tee, // signer-admin, cluster.json and the splits, from the startup checks
				params.beaconNodeUrl, // Beacon node URL
				params.missingKeysTolerance, // Missing keys tolerance
			);
		} else {
			console.log("Step 3: Creating the withdrawal messages and signing them with the remote signer...");

			signatures = await signWithdrawalMessages(
				kapiJsonResponse.data, // Validators data (public keys)
				kapiJsonResponse.meta.clBlockSnapshot.epoch, // Epoch from Kapi
				params.remoteSignerUrl, // Remote signer URL
				params.beaconNodeUrl, // Beacon node URL
				params.missingKeysTolerance, // Missing keys tolerance
				params.useCurrentForkVersion // Use current fork version instead of Capella
			);
		}

		allSignatures.push(...signatures);
	}

	console.log("\n");
	console.log("Step 4: Encrypt the signed messages with the password file and save them to the output folder...");

	await encryptMessages(
		allSignatures, // Signed messages from every pair
		params.outputFolder, // Output folder
		params.password, // File with the password
	);

	console.log("\n");
	console.log("lido-withdrawals-automation completed successfully.");

}

function printTeeSummary(tee) {
	console.info(`signer-admin: ${tee.signerAdminBin}`);
	console.info(`Cluster: ${tee.clusterFile} (${tee.signers.map((s) => s.label).join(", ")})`);
	for (const cert of tee.certificates) {
		const hours = (cert.remainingMs / 3600000).toFixed(1);
		console.info(`Admin certificate: ${cert.path} (${cert.subject}), valid until ${cert.notAfter.toISOString()} (${hours} h left)`);
	}
	if (tee.shareConfig) {
		const shares = Object.entries(tee.shareConfig.shares).map(([name, index]) => `${name}:${index}`).join(", ");
		console.info(`Split: ${tee.shareConfig.t} of ${tee.shareConfig.n} from TEE_THRESHOLD and TEE_SHARES (${shares}). Keys no signer holds are skipped.`);
	} else {
		const totalKeys = tee.splits.reduce((sum, split) => sum + split.keys, 0);
		console.info(`Imports: ${tee.splits.length} split file${tee.splits.length === 1 ? "" : "s"} with ${totalKeys} keys in ${tee.importsDir}`);
	}
	for (const warning of tee.warnings) {
		console.warn("Warning: " + warning);
	}
}

main();

// Cath all unhanded exceptions
process.on("unhandledRejection", (error) => {
	console.error("lido-withdrawals-automation failed. Error:", error.message);
	process.exit(1);
});
