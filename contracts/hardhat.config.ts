import hardhatToolboxViem from "@nomicfoundation/hardhat-toolbox-viem";
import { configVariable, defineConfig } from "hardhat/config";

export default defineConfig({
  plugins: [hardhatToolboxViem],
  solidity: {
    version: "0.8.28",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
    },
  },
  networks: {
    // `npm run node` in another terminal
    localhost: {
      type: "http",
      url: "http://127.0.0.1:8545",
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
