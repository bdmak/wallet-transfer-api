const express = require("express");
const mongoose = require("mongoose");
const User = require("../models/User");
const Wallet = require("../models/Wallet");
const Transaction = require("../models/Transaction");

const router = express.Router();

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

router.post("/seed", async (req, res) => {
  try {
    const { fromUserId, toUserId, fromBalance = 500, toBalance = 100 } = req.body;

    if (!isValidObjectId(fromUserId) || !isValidObjectId(toUserId)) {
      return res.status(400).json({ message: "Valid fromUserId and toUserId ObjectIds are required" });
    }

    await User.updateOne(
      { _id: fromUserId },
      { $setOnInsert: { name: "Sender User", email: `sender-${fromUserId}@example.com` } },
      { upsert: true }
    );
    await User.updateOne(
      { _id: toUserId },
      { $setOnInsert: { name: "Receiver User", email: `receiver-${toUserId}@example.com` } },
      { upsert: true }
    );

    const wFrom = await Wallet.findOneAndUpdate(
      { userId: fromUserId },
      { $set: { balance: Number(fromBalance) }, $setOnInsert: { userId: fromUserId } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );
    const wTo = await Wallet.findOneAndUpdate(
      { userId: toUserId },
      { $set: { balance: Number(toBalance) }, $setOnInsert: { userId: toUserId } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    return res.json({
      message: "Seeded wallets",
      fromWallet: wFrom,
      toWallet: wTo,
    });
  } catch (err) {
    return res.status(500).json({ message: "Seed error", error: err.message });
  }
});

// POST /api/wallet/transfer
// Expects header: Idempotency-Key: <unique-key>
// Expects body: { toUserId, amount, fromUserId? } (or req.user._id if auth middleware is attached)
router.post("/transfer", async (req, res) => {
  const idempotencyKey = req.header("Idempotency-Key");
  const fromUserId = req.user?._id || req.header("x-user-id") || req.body.fromUserId;
  const { toUserId, amount } = req.body;

  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    return res.status(400).json({ message: "Idempotency-Key header is required" });
  }

  const trimmedKey = idempotencyKey.trim();

  // Return stored response immediately if this Idempotency-Key was already processed
  const existingTx = await Transaction.findOne({ idempotencyKey: trimmedKey });
  if (existingTx) {
    return res.status(existingTx.responseStatus || 200).json({
      ...(existingTx.responseBody || {}),
      idempotentReplay: true,
    });
  }

  const numericAmount = Number(amount);
  if (!isValidObjectId(fromUserId) || !isValidObjectId(toUserId)) {
    return res.status(400).json({ message: "Valid fromUserId and toUserId are required" });
  }

  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ message: "Amount must be a positive number" });
  }

  if (String(fromUserId) === String(toUserId)) {
    return res.status(400).json({ message: "Cannot transfer funds to the same wallet" });
  }

  const session = await mongoose.startSession();

  try {
    let finalResponse;

    await session.withTransaction(async () => {
      // Atomic debit only when balance >= numericAmount
      const debitedWallet = await Wallet.findOneAndUpdate(
        { userId: fromUserId, balance: { $gte: numericAmount } },
        { $inc: { balance: -numericAmount } },
        { new: true, session }
      );

      if (!debitedWallet) {
        const err = new Error("Insufficient balance");
        err.statusCode = 400;
        throw err;
      }

      // Atomic credit to recipient wallet
      const creditedWallet = await Wallet.findOneAndUpdate(
        { userId: toUserId },
        { $inc: { balance: numericAmount }, $setOnInsert: { userId: toUserId } },
        { new: true, upsert: true, setDefaultsOnInsert: true, session }
      );

      const responseBody = {
        success: true,
        message: "Transfer completed",
        fromUserId,
        toUserId,
        amount: numericAmount,
        fromBalance: debitedWallet.balance,
        toBalance: creditedWallet.balance,
      };

      const [createdTx] = await Transaction.create(
        [
          {
            from: fromUserId,
            to: toUserId,
            amount: numericAmount,
            status: "success",
            idempotencyKey: trimmedKey,
            responseStatus: 200,
            responseBody,
          },
        ],
        { session }
      );

      finalResponse = {
        statusCode: 200,
        body: {
          ...responseBody,
          transactionId: createdTx._id,
        },
      };
    });

    return res.status(finalResponse.statusCode).json(finalResponse.body);
  } catch (err) {
    // Handle concurrent requests sent with the exact same Idempotency-Key
    if (err.code === 11000) {
      const concurrentTx = await Transaction.findOne({ idempotencyKey: trimmedKey });
      if (concurrentTx) {
        return res.status(concurrentTx.responseStatus || 200).json({
          ...(concurrentTx.responseBody || {}),
          idempotentReplay: true,
        });
      }
    }

    if (err.statusCode === 400) {
      const failBody = {
        success: false,
        message: err.message,
      };

      await Transaction.updateOne(
        { idempotencyKey: trimmedKey },
        {
          $setOnInsert: {
            from: fromUserId,
            to: toUserId,
            amount: numericAmount,
            status: "failed",
            idempotencyKey: trimmedKey,
            responseStatus: 400,
            responseBody: failBody,
          },
        },
        { upsert: true }
      ).catch(() => {});

      return res.status(400).json(failBody);
    }

    return res.status(500).json({
      success: false,
      message: "Transfer failed",
      error: err.message,
    });
  } finally {
    await session.endSession();
  }
});

module.exports = router;