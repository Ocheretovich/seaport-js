import { expect } from "chai"
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  type Hash,
  http,
  parseEther,
  parseGwei,
  type RpcTransaction,
} from "viem"
import { erc721Abi } from "../src/abi/erc"
import { ItemType } from "../src/constants"
import { SeaportError } from "../src/errors"
import { Seaport } from "../src/seaport"
import { describeWithFixture } from "./utils/setup"

describeWithFixture("Approval transaction replacements", fixture => {
  for (const [reason, confirmations] of [
    ["cancelled", 1],
    ["replaced", 1],
    ["repriced", 1],
    ["changed-calldata", 1],
    ["cancelled", 2],
    ["repriced", 2],
  ] as const) {
    it(`handles a ${reason} approval with ${confirmations} confirmation(s)`, async () => {
      const { chain, accounts, testClient, testErc721, seaportContract } =
        fixture
      const [offerer, other] = accounts
      const nftId = 1n
      await testErc721.write.mint([offerer, nftId])

      // Unlike the fixture's usual wallet transport, this one returns the
      // pending transaction hash without waiting for a receipt.
      let signatures = 0
      const walletClient = createWalletClient({
        chain,
        account: offerer,
        transport: http(process.env.SEAPORT_JS_RPC_URL, {
          onFetchRequest: async request => {
            const { method } = await request.clone().json()
            if (method === "eth_signTypedData_v4") signatures++
          },
        }),
      })
      let replacementHash: Hash | undefined
      let confirmed = false
      const publicClient = createPublicClient({
        chain,
        cacheTime: 0,
        pollingInterval: 50,
        transport: http(process.env.SEAPORT_JS_RPC_URL, {
          batch: false,
          onFetchResponse: async response => {
            const { result } = await response.clone().json()
            // For two confirmations, mine the extra block only after viem
            // reads the replacement receipt in its first block.
            if (
              confirmations === 2 &&
              replacementHash &&
              result?.transactionHash === replacementHash &&
              !confirmed
            ) {
              confirmed = true
              await testClient.mine({ blocks: 1 })
            }
            // Wait until viem has fetched the pending approval before
            // replacing it, so receipt polling knows its original nonce.
            if (
              replacementHash ||
              !result?.hash ||
              result.blockNumber !== null ||
              result.to?.toLowerCase() !== testErc721.address.toLowerCase()
            ) {
              return
            }
            const transaction = result as RpcTransaction
            const sameTarget =
              reason === "repriced" || reason === "changed-calldata"
            replacementHash = await walletClient.sendTransaction({
              to: sameTarget
                ? testErc721.address
                : reason === "cancelled"
                  ? offerer
                  : other,
              nonce: Number(transaction.nonce),
              gas: sameTarget ? BigInt(transaction.gas) : 21000n,
              gasPrice: parseGwei("100"),
              data:
                reason === "repriced"
                  ? transaction.input
                  : reason === "changed-calldata"
                    ? encodeFunctionData({
                        abi: erc721Abi,
                        functionName: "setApprovalForAll",
                        args: [seaportContract.address, false],
                      })
                    : "0x",
              value: 0n,
            })
            await testClient.mine({ blocks: 1 })
          },
        }),
      })
      const seaport = new Seaport({
        publicClient,
        walletClient,
        seaportAddress: seaportContract.address,
      })
      const useCase = await seaport.createOrder({
        startTime: 0n,
        offer: [
          {
            itemType: ItemType.ERC721,
            token: testErc721.address,
            identifier: nftId,
          },
        ],
        consideration: [{ amount: parseEther("1"), recipient: offerer }],
      })
      expect(useCase.actions.map(action => action.type)).to.deep.eq([
        "approval",
        "create",
      ])

      await testClient.setAutomine(false)
      try {
        const result = await useCase
          .executeAllActions({ confirmations, timeout: 5000 })
          .then(
            order => ({ order, error: undefined }),
            (error: unknown) => ({ order: undefined, error }),
          )
        expect(replacementHash).not.to.eq(undefined)
        expect(
          (
            await fixture.publicClient.getTransactionReceipt({
              hash: replacementHash!,
            })
          ).status,
        ).to.eq("success")
        const approved = await testErc721.read.isApprovedForAll([
          offerer,
          seaportContract.address,
        ])
        if (reason === "repriced") {
          expect(result.error).to.eq(undefined)
          expect(result.order?.signature).to.not.eq(undefined)
          expect(approved).to.eq(true)
          expect(signatures).to.eq(1)
        } else {
          expect(approved).to.eq(false)
          expect(result.error).to.be.instanceOf(SeaportError)
          expect((result.error as SeaportError).code).to.eq("APPROVAL_REPLACED")
          expect((result.error as SeaportError).message).to.include(
            replacementHash,
          )
          expect(signatures).to.eq(0)
        }
      } finally {
        await testClient.setAutomine(true)
      }
    })
  }
})
