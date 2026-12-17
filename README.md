[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
![GitHub package.json version](https://img.shields.io/github/package-json/v/Stakely/lido-withdrawals-automation)
[![GitHub issues](https://img.shields.io/github/issues/Stakely/lido-withdrawals-automation.svg)](https://github.com/Stakely/lido-withdrawals-automation/issues)
[![GitHub stars](https://img.shields.io/github/stars/Stakely/lido-withdrawals-automation.svg)](https://github.com/Stakely/lido-withdrawals-automation/stargazers)

# Lido Withdrawals Automation by Stakely.io

Lido Withdrawals Automation is a command-line tool that assists with the LIDO validators withdrawal process. The tool streamlines the procedure by fetching validators data, generating withdrawal messages, signing them with a remote signer, encrypting the signed messages, and saving them to the output folder.

![lido_withdrawals_automation](https://user-images.githubusercontent.com/8404210/231833396-3897fa1a-1669-4652-8469-c4bf0b5a811a.png)

## Features

- Fetches validator data from the Kapi endpoint
- Creates withdrawal messages and signs them using the remote signer
- Encrypts the signed messages using the specified password
- Saves the encrypted messages to a specified output folder

## Prerequisites

- Node.js >= v22.x
- pnpm (the repository pins the version in the `packageManager` field, so `corepack enable` is enough)
- Access to a local kAPI endpoint
- Access to a web3 remote signer endpoint, or to a Lido TEE signer cluster through `signer-admin` (see [TEE signer mode](#tee-signer-mode))
- Access to a beacon node endpoint

## Installation

1. Clone the repository:

```bash
git clone https://github.com/Stakely/lido-withdrawals-automation.git
```

2. Change to the project directory:

```bash
cd lido-withdrawals-automation
```

3. Install the dependencies:

```bash
pnpm install
```

## Configuration

Create a `.env` file in the project root folder and set the following environment variables:

```
WITHDRAWALS_SCOPE=<modules_to_operators_mapping>
KAPI_URL=<kapi_endpoint_url>
REMOTE_SIGNER_URL=<remote_signer_url>
PASSWORD=<password_to_encrypt_signed_messages>
OUTPUT_FOLDER=<path_to_output_folder>
BEACON_NODE_URL=<beacon_node_url>
MISSING_KEYS_TOLERANCE=<missing_keys_tolerance>
```

Replace the placeholders with your actual values. For example:

```
WITHDRAWALS_SCOPE={"1":[{"id":123,"percent":50}],"4":[{"id":0,"percent":10},{"id":1,"percent":10}]}
KAPI_URL=https://example.com/kapi
REMOTE_SIGNER_URL=https://remotesigner.local:8080
PASSWORD=mysecretpassword
OUTPUT_FOLDER=/path/to/your/output-folder
BEACON_NODE_URL=http://localhost:5052
MISSING_KEYS_TOLERANCE=0
```

### `WITHDRAWALS_SCOPE`

`WITHDRAWALS_SCOPE` lets you process several staking modules and operators in a single run. It is a JSON object where:

- The **key** is the staking module ID.
- The **value** is a non-empty array of operators, each one an object with:
  - `id`: the operator ID, an integer `>= 0` (`0` is allowed).
  - `percent`: the percentage of that operator's validators to withdraw, an integer between `1` and `100`.

Each module/operator pair is fetched from the KAPI independently with its own `percent`, so `WITHDRAWALS_SCOPE={"1":[{"id":123,"percent":50}],"4":[{"id":0,"percent":10}]}` withdraws 50% of operator 123 in module 1 and 10% of operator 0 in module 4.

`MISSING_KEYS_TOLERANCE` is global and applied per pair. The output stays flat in `OUTPUT_FOLDER` (file names are unchanged). Signatures are encrypted once at the end, so if any pair fails the whole process aborts without writing partial output.

### Deprecated variables

`MODULE_ID`, `OPERATOR_ID` and `PERCENTAGE` are deprecated and will be removed in a future version. They still work as a single-pair fallback: when all three are set (and `WITHDRAWALS_SCOPE` is not), the tool prints a deprecation warning and maps them internally to `{"<MODULE_ID>":[{"id":<OPERATOR_ID>,"percent":<PERCENTAGE>}]}`. Note the legacy `OPERATOR_ID` still requires a value `> 0`, while `WITHDRAWALS_SCOPE` allows operator `id` `0`.

Setting `WITHDRAWALS_SCOPE` **together with** any of `MODULE_ID`/`OPERATOR_ID`/`PERCENTAGE` makes the tool exit with an error: use only one of the two approaches.

## TEE signer mode

With `SIGNER_MODE=tee` the tool signs the exits with a [Lido TEE signer](https://github.com/lidofinance/tee-signer) cluster instead of a web3signer compatible remote signer. The TEE gateway refuses voluntary exits by policy, so each exit is signed with `signer-admin exit`, which asks the signers for their partial signatures with an admin client certificate and combines them. Everything else (KAPI, scope, tolerance, encryption and output files) works as in the remote signer mode.

```
SIGNER_MODE=tee
TEE_SIGNER_ADMIN_BIN=/path/to/tee-signer/build/x86_64/bin/signer-admin
TEE_CLUSTER_FILE=/path/to/tee-setup/cluster.json
TEE_IMPORTS_DIR=/path/to/tee-setup/imports
```

- `TEE_SIGNER_ADMIN_BIN`: absolute path of the `signer-admin` binary.
- `TEE_CLUSTER_FILE`: the `cluster.json` that `signer-admin` uses. The client certificate of each signer's `cloud.json` must be an admin certificate, the only role allowed to sign an exit.
- `TEE_IMPORTS_DIR`: a folder with one subfolder per import, each with the `split.json` of that import. The tool finds the split of each key there. A key in no split counts as a missing key for `MISSING_KEYS_TOLERANCE`.

`signer-admin exit` needs a split file only for the threshold and the share index of each signer, which are the same for every import of a cluster. On a machine without the split files, set them instead of `TEE_IMPORTS_DIR`:

```
TEE_THRESHOLD=3
TEE_SHARES=hoodi-1:1,hoodi-2:2,hoodi-3:3,hoodi-4:4
```

The tool then writes a temporary split file for each exit. It cannot know in advance which keys the cluster holds, so a key that every signer reports it does not hold counts as a missing key. Any other signer failure stops the run.

`REMOTE_SIGNER_URL` is not used in this mode, and `USE_CURRENT_FORK_VERSION=true` is refused: the TEE signer always signs exits with the Capella fork version (EIP-7044).

Before fetching anything, the tool checks that:

- the binary exists, is executable and has the `exit` command;
- `cluster.json`, every setup and `cloud.json` it names, and their client certificate and key exist;
- the client certificate parses, matches its key, is within its validity period and carries the admin role. It warns when it expires within the hour;
- every `split.json` is well formed, no key is in two splits, and each split has its threshold of share holders in `cluster.json` (or, with `TEE_THRESHOLD` and `TEE_SHARES`, that they are consistent and `cluster.json` has the threshold of the named signers).

It reports every failed check at once and exits without signing anything.

The tool does not trust what `signer-admin` writes. For each validator it checks, before signing, that the beacon node has that key at that index, and after signing, that the exit has exactly the expected fields, the requested epoch and validator index, and a BLS signature that verifies under the validator key with the chain's Capella fork version and genesis validators root. Any failure stops the run before anything is written.

## Usage

Run the script using the following command:

```bash
pnpm start
```

The script will check the environment variables and prompt you for any missing values. If neither `WITHDRAWALS_SCOPE` nor the deprecated trio is set, the interactive prompts ask for a single module ID, operator ID and percentage. After providing the required information, the script will fetch validator data, create withdrawal messages, sign them, encrypt the signed messages, and save them to the output folder.

## Contributing

Feel free to submit issues, feature requests, or pull requests to contribute to this project.

## About Stakely

Stakely is a professional Staking-as-a-Service company based in Spain, specializing in Proof-of-Stake blockchains. Since our launch in 2018, we have enhanced our infrastructure, monitoring, and automation systems to provide optimal performance and security measures for over 40 blockchains.

To learn more about Stakely and our services, visit [our website](https://stakely.io).

## License

This project is released under the [MIT License](https://opensource.org/licenses/MIT).

MIT License

Copyright (c) 2025 Stakely

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
