# Elpha (ELPHA)

Elpha is a mineable ERC-20 token on BNB Smart Chain. RandomX miners and pools generate `rx/0` work and independent helpers certify valid work before the settlement contract mints ELPHA directly to reward wallets. Senders pay normal BNB network gas for ELPHA transfers. The relayer pays the BNB gas for mining settlement, so reward recipients can start with empty wallets. [BNB Smart Chain developer guide](https://docs.bnbchain.org/bnb-smart-chain/developers/quick-guide/)

| Parameter | Rule |
| --- | --- |
| Symbol | ELPHA |
| Issuance cap | 700,000,000 ELPHA, with 18 decimals and zero genesis supply |
| Target mining interval | 120 seconds, retargeted every 32 accepted mining blocks |
| Full block reward | 300 ELPHA |
| Miner | 150 ELPHA directly to the BSC payout address in the mining proof |
| Online helpers | 110 ELPHA shared by the helpers whose signatures are included in the settled block |
| Cleaner | 40 ELPHA directly to the public BSC address configured at deployment |
| Helper bond | 10,000 ELPHA locked per regular committee member |
| Bootstrap | Up to 2,000 mining blocks before a bonded committee is required |
| Final block | The remaining 100 ELPHA follows the same proportions, with rounding in base units |

## Run the local rehearsal

Building from a Git clone requires Git, Node.js 22 or later, CMake, and C and C++ compilers. `npm run build` automatically initializes the `vendor/RandomX` submodule at the pinned v1.2.3 revision and compiles the native verifier. Use `npm run build:randomx` to build just the verifier. `npm test` runs the full build before testing. [Pinned RandomX source](https://github.com/tevador/RandomX/tree/12f2c2ffe2108d6cf54c391fee33c8bc3646cdab)

The mining rehearsal requires XMRig. It starts a local Anvil chain and uses temporary accounts. [XMRig algorithms](https://xmrig.com/docs/algorithms) · [Anvil](https://getfoundry.sh/anvil/)

```sh
npm ci
npm test
XMRIG_BIN=/path/to/xmrig npm run demo
```

For custom builds, `RANDOMX_SOURCE` selects a source checkout and `RANDOMX_LIB` can point to an existing compatible `librandomx.a`. `ANVIL_BIN` selects an installed Anvil executable when a bundled platform binary is unavailable. The rehearsal verifies a real XMRig proof and direct settlement to a miner with no gas, three paid helpers, one offline helper earning zero, the cleaner payout, and a transfer funded by the sender.

## Deploy and operate on BSC testnet

1. Copy `.env.example` to `.env` and restrict it to the service account. Set a BSC testnet RPC, chain ID `97`, four or more independent initial helper addresses, the [cleaner’s public BSC address](#set-the-cleaner-address), and a testnet-funded deployment wallet. Key files contain one `0x`-prefixed private key and should have mode `0600`. The deployment requires nonzero, distinct helper addresses and a valid mining target. BSC mainnet uses chain ID `56`. [BNB Smart Chain network information](https://docs.bnbchain.org/bnb-smart-chain/developers/json_rpc/json-rpc-endpoint/)
2. Run `npm run build` and `npm run deploy`. Save the reported address as `ELP_CONTRACT`. Supply is zero until a certified mining block settles. The contract sets the ticker at deployment. Contracts already deployed with `ELP` keep that ticker on-chain.
3. Run `npm run helper` on each helper's host. Give each host its own key, a durable `ELP_HELPER_JOURNAL`, and an independent BSC RPC. Use a randomly generated `ELP_HELPER_TOKEN` of at least 32 characters. The gateway uses the same token to request signatures over HTTPS. Loopback HTTP is available for local testing and private tunnels.
4. Set `ELP_HELPERS` to the comma-separated helper endpoint URLs on the gateway. Configure the relayer key separately with testnet BNB for settlement gas and run `npm run gateway`. The gateway binds to loopback by default. Set `ELP_STRATUM_HOST` and `ELP_STRATUM_PORT` to configure the listener. A non-loopback listener requires TLS. A private tunnel or TLS reverse proxy can use the existing loopback listener.
5. Mine using the receiving BSC wallet address as the XMRig username. The password field is a Stratum placeholder.

```sh
xmrig --url 127.0.0.1:3333 --algo rx/0 \
  --user YOUR_BSC_WALLET_ADDRESS --pass x --keepalive
```

A Stratum acceptance means the gateway received valid work. BSC settlement establishes the payout. Import the ELPHA contract in a BSC wallet and verify its `BlockMined` and `HelperPaid` events to confirm a reward.

## Verification and trust

- Elpha mining heights are a separate sequence settled as transactions on BSC. The contract commits each accepted mine to the prior ELPHA block, the eligible mining round, the RandomX seed and target, the miner, and the exact nonce and digest. Proofs bind to the BSC chain ID and contract address. Only the next valid height can settle.
- The verifier builds the full RandomX blob from canonical work and recomputes the submitted hash. The miner-specific commitment and per-job salt prevent relabelling a solution for a different payout address. Helpers check the BSC tip again after hashing and durably record their first signature for a height and round. Keep the journal with the key and operate each key from a single helper instance.
- The contract uses BSC timestamps for mining rounds and retargeting. The committee starts with 4 to 16 independent signing addresses. A certificate needs strictly more than two thirds of the configured keys. With four helpers, three can issue a block. When the quorum is offline or divided, issuance waits until a new round can be certified. Previously settled blocks follow BSC finality and the checkpoint rules below.
- BSC checks the signature certificate and the submitted digest's numerical target. The helper quorum is trusted to perform RandomX verification off-chain. A colluding quorum could certify invalid computation, so separate operators and independently controlled keys are part of the security model. The cleaner wallet is fixed at deployment. Helper membership changes use the timelocked rotation below. Preserve the signing keys and their durable journals. If recovery leaves a `.lock` file, verify the old signer process is stopped and the journal is intact before removing that file.
- The repository includes a local rehearsal and BSC deployment tooling. Public deployment needs the chosen cleaner and helper addresses and the appropriate funded signer accounts. Review the contract and rehearse it on testnet before assigning real value to mining rewards.

Project repository: [elphachain/elpha](https://github.com/elphachain/elpha).

## Optimistic RandomX settlement on testnet

The `OptimisticElpha` contract accepts a bonded announcement for the next mining block. The announcement publishes the canonical 32-byte seed, 76-byte mining blob, result, and initial machine state. Helpers replay the guest and sign the claim ID, block ID, relayer address, and machine states. Certification publishes the terminal state and starts the challenge window. The trace deadline is independent of the original mining round. Settlement waits until the challenge window closes and every open challenge is resolved.

Anyone can post a BNB challenge bond. The relayer posts the machine state at the midpoint, and the challenger selects the half it disputes. At a one-instruction interval, either side can submit an access-log witness for the pinned Cartesi stepper to verify. A missing relayer response or step witness rejects the claim. A missing challenger choice forfeits the challenger’s bond. A successful challenger recovers their deposit and receives half the slashed relayer and signer bonds. The other half stays permanently locked in the contract, so a self-challenge cannot recover it. This model depends on an independent participant watching claims and submitting challenges and moves before their deadlines. [Cartesi one-step verification](https://docs.cartesi.io/fraud-proofs/fraud-proof-basics/state-transition-function/)

The optimistic deployment supports local chains and BSC testnet. It processes one pending claim at a time, so challenge windows and disputes add to the time between payouts. Use the claim CLI to replay the guest, certify, propose, challenge, and settle testnet work. The automatic mining gateway uses the legacy settlement path. Before a public rollout, measure witness gas and replay time at full difficulty, automate watch and response coverage, and review the guest snapshot and bond parameters independently.

### Build and prepare the guest

Use the Cartesi Machine v0.22.0 Lua bindings and CLI, a RISC-V Linux C and C++ toolchain, `mkfs.ext2`, and a Cartesi kernel. The snapshot pins the guest program, kernel, and memory layout for every claim. Share the same cycle-zero snapshot with each helper and challenger, who can recompute the template root. [Cartesi emulator v0.22.0](https://github.com/cartesi/machine-emulator/releases/tag/v0.22.0) · [Cartesi kernel v0.21.0](https://github.com/cartesi/machine-linux-image/releases/tag/v0.21.0)

```sh
npm ci
npm run build
npm run build:cartesi-step
npm run build:randomx-guest
bash scripts/build-trace-machine.sh /path/to/cartesi-linux.bin build/randomx-machine
lua5.4 verifier/trace.lua template build/randomx-machine > build/randomx-template.json
```

Run `ELP_TRACE_SNAPSHOT=build/randomx-machine npm run test:cartesi` to rehearse the complete claim and payout on an isolated Anvil chain. This includes one full RandomX replay inside Cartesi and can take several minutes.

In addition to the normal deployment settings, set `ELP_TRACE_TEMPLATE` to the template JSON path and `ELP_TRACE_BITS` to the base-2 logarithm of the fixed trace length. Set `ELP_TRACE_SECONDS`, `ELP_CHALLENGE_SECONDS`, and `ELP_DISPUTE_MOVE_SECONDS` for trace certification, challenge entry, and each dispute move. Set the decimal BNB terms `ELP_CLAIM_BOND_BNB`, `ELP_SIGNER_BOND_BNB`, and `ELP_CHALLENGE_BOND_BNB`. Set `ELP_DISPUTE_KEY_FILE` to the funded key used for the current relayer, signer stake deposit, or challenger action. Run `npm run deploy:optimistic` and use its `ELP_CONTRACT` address.

### Submit and dispute a claim

Export the candidate's `MinedBlock` as `work.json` with its actual RandomX `powHash`. `npm run -s fraud -- work MINER SALT NONCE HASH` formats those fields against the current mining round. Announce the candidate within that round. The command reports its claim ID. Each helper replays the published input independently and signs its own result JSON. Use the deployment's trace length in all replays. For `ELP_TRACE_BITS=60`, the trace length is `1152921504606846976`.

```sh
npm run -s fraud -- announce work.json
npm run -s fraud -- input work.json > input.bin
lua5.4 verifier/trace.lua result build/randomx-machine input.bin 1152921504606846976 > result.json
npm run -s fraud -- stake AMOUNT_IN_BNB
npm run -s fraud -- sign CLAIM_ID result.json > helper-a.json
npm run -s fraud -- certify CLAIM_ID result.json helper-a.json helper-b.json helper-c.json
```

Use `ELP_HELPER_KEY_FILE` for the signature. For a four-helper committee, a quorum requires three separate signatures. The signer stake deposit comes from the same address as its signature. The `announce` and `certify` commands use the relayer's `ELP_DISPUTE_KEY_FILE`. If the relayer misses the trace deadline, `fraud -- expire CLAIM_ID` forfeits the claim bond and reopens mining at that height.

Helpers and challengers can recover the original 108-byte input directly from the announcement receipt with `npm run -s fraud -- input-claim CLAIM_ID ANNOUNCEMENT_TX_HASH > input.bin`.

Use `npm run -s fraud -- challenge CLAIM_ID` from a challenger key and read the interval with `npm run -s fraud -- status CLAIM_ID CHALLENGER_ADDRESS`. The relayer computes the state at `lo + (hi - lo) / 2` rounded down with `trace.lua state` and posts it using `fraud -- midpoint CLAIM_ID CHALLENGER_ADDRESS STATE`. The challenger independently replays that index and submits `fraud -- left CLAIM_ID` if the states differ or `fraud -- right CLAIM_ID` if they match. Once the interval contains one step, run the following command with the interval’s `lo` index.

```sh
lua5.4 verifier/trace.lua witness build/randomx-machine input.bin LO > witness.json
npm run -s fraud -- prove CLAIM_ID CHALLENGER_ADDRESS witness.json
```

Any account can resolve a missed turn with `fraud -- timeout CLAIM_ID CHALLENGER_ADDRESS` or settle an unchallenged or successfully defended claim with `fraud -- settle CLAIM_ID work.json`. A challenger whose game was still open when a separate challenge rejected the claim can recover its deposit with `fraud -- refund CLAIM_ID`. Use `fraud -- unstake AMOUNT_IN_BNB` to unlock unused signer stake into withdrawal credit and `fraud -- withdraw RECIPIENT` to collect funds.


## Checkpoints and emergency mining control

Elpha records a checkpoint at genesis, every 32 accepted ELPHA blocks, and at the supply cap. Each checkpoint links to the previous checkpoint and commits to the accepted ELPHA head, the BSC anchor block, the next difficulty and RandomX seed, and cumulative supply. New mining work and helper signatures bind to the latest on-chain checkpoint and the current mining security epoch. View the record with `checkpoints(height)` or the `CheckpointRecorded` event.

Helpers read the checkpoint from a BSC `finalized` block and verify its digest and BSC anchor. They keep the latest verified checkpoint in their durable signing journals. They stop signing when a node falls behind the saved checkpoint, contradicts finalized history, or reports finality more than 120 seconds behind its head. Configure `ELP_CHECKPOINT_WITNESS_RPC` with a separate RPC provider to require matching state at a common finalized block. On a new host, set `ELP_PINNED_CHECKPOINT_HEIGHT` and `ELP_PINNED_CHECKPOINT_HASH` from a checkpoint you verified independently. This protects against accepting a conflicting history on first startup. [BSC finality and RPC reference](https://docs.bnbchain.org/bnb-smart-chain/developers/json_rpc/bsc-api-list/)

Check status and prepare an emergency pause request on a trusted host. Distribute the request file to the helpers for separate review and signatures. Only signature files cross between operators. Submit from a funded relayer after collecting more than two thirds of the configured helper keys.

```sh
npm run -s security -- status
npm run -s security -- prepare pause > pause.json
npm run -s security -- sign pause pause.json > helper-a.json
npm run -s security -- submit pause pause.json helper-a.json helper-b.json helper-c.json
```

For a four-member committee the submit command above uses three distinct helpers, each running the sign command with its own credentials. For recovery, prepare a fresh `resume` request and collect a new quorum. Requests expire in 20 minutes by default and are bound to the chain, contract, checkpoint, action, and security epoch. A pause blocks mining settlement while ERC-20 transfers continue. A pause or resume invalidates outstanding mining proofs and signatures. Paused time is excluded from the next difficulty calculation.

The mining, checkpoint, and rotation protocol uses EIP-712 domain version 5. Deploy the updated contract and use the matching helper and gateway software together. The deployment remains an immutable BSC contract, and its helper quorum is trusted to verify RandomX correctly. [EIP-712 typed data](https://eips.ethereum.org/EIPS/eip-712)


## Replacing helper keys

Helpers can replace a lost or retired key while the active committee can still form its quorum. The current committee signs the exact replacement list, which is published on BSC with a **24-hour activation delay**. The incoming committee supplies its own quorum of signatures to prove control of the proposed keys. After the delay, any funded submitter carrying those signatures can activate the list within seven days. The outgoing quorum can cancel a pending proposal during that window.

1. Run `npm run -s committee -- status` to check the active roster, quorum, and pending change. Verify that every incoming wallet has [registered its bond](#register-a-helper). Bring incoming helpers online in standby, and include their endpoints in the gateway's `ELP_HELPERS` list. Standby helpers refuse mining votes until they become active on the finalized chain.
2. Run `npm run -s committee -- prepare ADDRESS1,ADDRESS2,ADDRESS3,ADDRESS4 > rotation.json`. Confirm the full replacement list on each operator's host.
3. On each eligible current helper run `npm run -s committee -- sign schedule rotation.json > current-a.json`. Collect the current quorum and run `npm run -s committee -- schedule rotation.json current-a.json current-b.json current-c.json`.
4. On each eligible incoming helper run `npm run -s committee -- sign activate rotation.json > incoming-a.json`. Once the delay has passed, collect the incoming quorum and run `npm run -s committee -- activate rotation.json incoming-a.json incoming-b.json incoming-c.json`. These example counts apply to four helpers. For other sizes use the quorum shown in status and the proposed list's threshold.
5. To cancel the pending proposal, collect the current quorum with `sign cancel` and submit the same request and signatures using `cancel`.

Activation removes the old keys, increments the mining security epoch, and invalidates outstanding mining proofs and control requests. Helpers and the gateway resume issuance once the committee change reaches BSC finality. Checkpoints preserve the roster commitment and epoch that applied when each checkpoint was recorded. A committee with fewer than its quorum of recoverable keys cannot authorize a replacement, so use independent key backups before launch.

## Remote XMRig connections

Set `ELP_STRATUM_TLS_CERT_FILE` and `ELP_STRATUM_TLS_KEY_FILE` to the PEM certificate chain and matching private key on the gateway. Use a TLS certificate with a current validity period. The gateway prints the leaf certificate's SHA-256 fingerprint. Distribute that fingerprint through an authenticated project channel and update miner pins when the leaf certificate changes. [XMRig pool TLS options](https://xmrig.com/docs/miner/config/pool)

```sh
xmrig --url mining.example.org:3333 --algo rx/0 \
  --user YOUR_BSC_WALLET_ADDRESS --pass x --keepalive \
  --tls --tls-fingerprint=TRUSTED_GATEWAY_FINGERPRINT
```

Use `XMRIG_BIN=/path/to/xmrig npm run demo -- --tls` for the local pinned-TLS rehearsal. It uses OpenSSL to generate a temporary test certificate. The gateway stops issuing jobs if it cannot verify checkpoints, finality, or the clock on a public BSC network. `npm run -s security -- status` prints the finalized checkpoint, current committee, quorum, remaining issuance, and mining target for operational checks.


## Connect another RandomX miner or pool

Elpha uses standard **RandomX `rx/0`** and CryptoNote Stratum. Direct miners can use a BSC payout address as their username, optionally followed by a worker label such as `0xADDRESS.rig1`. The gateway supports the usual `login`, `submit`, and keepalive messages. XMRig Proxy can use the gateway as its upstream with the intended BSC payout address. [XMRig pool options](https://xmrig.com/docs/miner/config/pool) · [XMRig Proxy](https://xmrig.com/proxy)

### Daemon mining

The gateway also serves mining RPC on `127.0.0.1:18081` by default. XMRig daemon mode validates the shape of its username as a CryptoNote address. Generate an Elpha daemon label from your BSC payout address for that mode. The label is a testnet-format identifier for use as a mining username. The embedded BSC address receives the ELPHA.

```sh
ELP_LABEL=$(npm run -s mining-alias -- YOUR_BSC_PAYOUT_ADDRESS)
xmrig --daemon --url 127.0.0.1:18081 --algo rx/0 --user "$ELP_LABEL"
```

Remote pool operators can use a private tunnel to the loopback RPC. A non-loopback RPC requires TLS and a bearer token of at least 32 characters. The independent Stratum listener accepts miners over TLS using a pinned certificate. Pool RPC credentials are separate from helper credentials.

### Pool RPC

Send JSON-RPC 2.0 requests to `/json_rpc`. The gateway supports `get_block_template`/`getblocktemplate`, `submit_block`/`submitblock`, `get_info`/`getinfo`, `get_height`/`getheight`, and block header lookups by height and at the current tip. Work templates carry a hashing blob, RandomX seed, little-endian nonce position, and a 32-byte reserved extranonce area. The wire template follows CryptoNote mining serialization and commits to the Elpha work round and BSC reward wallet. [CryptoNote daemon template and submission fields](https://www.getmonero.org/resources/developer-guides/daemon-rpc.html)

- Request a template with a BSC `wallet_address` or Elpha daemon label. `reserve_size` accepts up to 32 bytes. A pool may change the nonce and reserved bytes, rebuild the CryptoNote hashing blob, and submit the entire `blocktemplate_blob` with the selected values. Each pool tracks its own shares. Send only network-difficulty work back to Elpha.
- Use `elp_get_work` and `elp_submit_work` for asynchronous adapters. Submit the returned `job_id`, four-byte hex `nonce` as stored in the blob, optional 32-byte hex `extra_nonce`, and optional 32-byte hex `result`. The gateway recalculates RandomX and passes valid proofs through the same helper quorum as direct Stratum work. A queued candidate returns `height` and `blockId`. Poll `elp_get_block_status` with `height` and `block_id` for pending, included, finalized, or superseded status. Pass the receipt’s `round` and `securityEpoch` as `round` and `security_epoch` to detect expiration after a gateway restart. A candidate without a matching receipt is reported as unknown until its block is indexed. `submit_block` reports success after on-chain inclusion.
- Template polling `hash` and `top_block_hash` track the current work round so clients refresh even when the ELPHA height stays the same. The `elp_head_hash` field and indexed block headers report the actual Elpha chain hashes. Header lookups distinguish inclusion from BSC finality. Use `elp_reward_wei` for exact ELPHA units with 18 decimals. The compatibility `reward` and `expected_reward` fields use 12 decimals for CryptoNote tools.
- A mining pool receives the 150 ELPHA miner allocation in the BSC address used to request its work. Its payout scheduler should distribute workers' shares using ELPHA transfers on BSC, with BNB gas. Pools whose software assumes a specific coin's addresses, wallet RPC, or RandomX variant require an Elpha adapter.

Local verification supports `npm run demo -- --daemon` and `XMRIG_PROXY_BIN=/path/to/xmrig-proxy npm run demo -- --proxy`. Combine `--proxy --daemon` to exercise daemon templates through the proxy’s extranonce mode. Set `XMRIG_BIN` to an XMRig executable for the rehearsal. The 32-byte extranonce, archived block headers and helper registry are included in the version 5 contract. Use this version for the public deployment.


## Set the cleaner address

Use the cleaner’s public wallet or treasury address on BNB Smart Chain. Set it before deployment with the command below, or enter it as `ELP_CLEANER_ADDRESS` in the project’s `.env`. The command preserves other settings and creates the file from `.env.example` if needed.

```sh
npm run set-cleaner -- YOUR_PUBLIC_BSC_ADDRESS
```

The address receives 40 ELPHA for each full mining block. The deploy command prints the address recorded by the deployed contract. That recipient is fixed in the deployed contract. Changing `.env` affects future deployments. The cleaner’s private key stays with its owner.

## Register a helper

A regular committee member locks exactly **10,000 ELPHA** in the contract from the same BSC wallet it uses for helper signatures. The registration transaction uses BNB for network gas. Wallets can register themselves. Registration makes the wallet eligible for the existing quorum-approved committee rotation. Mining rewards go to active helpers whose signatures are included in a settled block. [BNB Smart Chain gas reference](https://docs.bnbchain.org/bnb-smart-chain/developers/quick-guide/)

Configure `ELP_CONTRACT`, the BSC RPC and chain ID, and a local `ELP_HELPER_KEY_FILE` for the helper wallet. Run:

```sh
npm run -s helper-registry -- status YOUR_PUBLIC_BSC_ADDRESS
npm run -s helper-registry -- register
```

A wallet that supports direct contract calls can use `registerHelper()` from the helper account. Registration locks the exact bond in one transaction. The status command reports the on-chain `symbol`, spendable and bonded amounts, committee membership, exit eligibility, and the remaining bootstrap allowance.

To release a bond, rotate the active helper out of the committee, then run `request-exit`. The wallet can withdraw after **seven days**, or cancel its exit while the bond remains on deposit. A registered candidate outside the active committee can request an exit directly. An exiting candidate cannot be admitted until it cancels the exit or registers again after withdrawal. The bond stays in escrow while the helper is active.

```sh
npm run -s helper-registry -- request-exit
npm run -s helper-registry -- withdraw
# While the bond is still on deposit, the helper can instead cancel the request.
npm run -s helper-registry -- cancel-exit
```

Elpha starts with zero ELPHA supply. The initial committee can certify at most **2,000 mining blocks** while ELPHA enters circulation. Before that limit, the active quorum can schedule a fully bonded committee. If the initial roster all registers, the same roster can complete the transition through the normal 24-hour rotation. If the limit arrives first, mining waits for the bonded committee to activate. Existing balances remain transferable. Once activated, future committees always require bonded members.
