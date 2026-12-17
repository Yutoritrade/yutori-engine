import hardhatToolboxViem from "@nomicfoundation/hardhat-toolbox-viem";
import { configVariable, defineConfig } from "hardhat/config";

export default defineConfig({
  plugins: [hardhatToolboxViem],
  solidity: {
    compilers: [{ version: "0.8.28", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true } }],
    // The book sits at the 24 KB limit: optimised for size (a little more gas per call, same behaviour).
    overrides: {
      "contracts/onchain/YutoriBook.sol": { version: "0.8.28", settings: { optimizer: { enabled: true, runs: 50 }, viaIR: true } },
      "contracts/onchain/YutoriShapeBook.sol": { version: "0.8.28", settings: { optimizer: { enabled: true, runs: 50 }, viaIR: true } },
    },
  },
  // Elysium's explorer is a Blockscout: verification goes there (no Etherscan key, no Sourcify for 99901).
  chainDescriptors: {
    99901: {
      name: "Elysium",
      blockExplorers: { blockscout: { name: "Elysium explorer", url: "https://elysium.kinetiq.xyz/explorer", apiUrl: "https://elysium.kinetiq.xyz/explorer/api" } },
    },
  },
  verify: { etherscan: { enabled: false }, sourcify: { enabled: false } },
  networks: {
    // `npm run node` in another terminal
    localhost: {
      type: "http",
      url: "http://127.0.0.1:8545",
    },
    // Local copies of the live chains, for rehearsals (scripts/rehearse-buyburn.ts): nothing is sent.
    elysiumFork: {
      type: "edr-simulated",
      chainType: "generic",
      chainId: 99901,
      forking: { url: process.env.ELYSIUM_RPC ?? "https://rpc.elysium.kinetiq.xyz" },
    },
    hyperEvmFork: {
      type: "edr-simulated",
      chainType: "generic",
      chainId: 999,
      forking: { url: process.env.HYPEREVM_RPC ?? "https://rpc.hyperliquid.xyz/evm" },
    },
    // Elysium testnet (Kinetiq's L2 for Hyperliquid, Arbitrum Orbit, HYPE gas)
    elysiumTestnet: {
      type: "http",
      chainType: "generic",
      chainId: 99801,
      url: process.env.ELYSIUM_TESTNET_RPC ?? "https://testnet-rpc.elysium.kinetiq.xyz",
      accounts: [configVariable("DEPLOYER_PRIVATE_KEY")],
    },
    // Elysium mainnet
    elysium: {
      type: "http",
      chainType: "generic",
      chainId: 99901,
      url: process.env.ELYSIUM_RPC ?? "https://rpc.elysium.kinetiq.xyz",
      accounts: [configVariable("DEPLOYER_PRIVATE_KEY")],
    },
  },
});
