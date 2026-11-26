import { Router, Request, Response } from "express";
import { Pool } from "pg";
import * as userHelpers from "../postgres/users";
import * as onboardingHelpers from "../postgres/onboarding";
import {
  kycSubmissionLimiter,
  statusCheckLimiter,
  adminActionLimiter,
  documentRetrievalLimiter,
  voucherClaimLimiter
} from "../middleware/rateLimiter";

export default function onboardingRouter(pool: Pool) {
  const router = Router();

  const getParam = (value: string | string[] | undefined): string =>
    Array.isArray(value) ? (value[0] ?? "") : (value ?? "");

  const validateWalletAddress = (value: unknown, res: Response): string | null => {
    const walletAddress = String(value || "").trim().toLowerCase();
    if (!userHelpers.isValidAddress(walletAddress)) {
      res.status(400).json({ success: false, error: "wallet_address must be a valid address" });
      return null;
    }
    return walletAddress;
  };

  const validateSignedWalletProof = (
    walletAddress: string,
    message: unknown,
    signature: unknown,
    expectedAction: string,
    res: Response
  ): boolean => {
    const msg = String(message || "").trim();
    const sig = String(signature || "").trim();
    if (!msg || !sig) {
      res.status(400).json({ success: false, error: "message and signature are required" });
      return false;
    }

    try {
      if (!onboardingHelpers.verifyWalletProof(walletAddress, msg, sig, expectedAction)) {
        res.status(401).json({ success: false, error: "signature verification failed" });
        return false;
      }
      return true;
    } catch (error: unknown) {
      const messageText = error instanceof Error ? error.message : String(error);
      res.status(401).json({ success: false, error: messageText });
      return false;
    }
  };

  const requireAdmin = (req: Request, res: Response): boolean => {
    const adminKey = String(req.headers["x-admin-api-key"] || "").trim();
    if (!adminKey || adminKey !== process.env.ADMIN_API_KEY) {
      res.status(401).json({ success: false, error: "Admin authorization required" });
      return false;
    }
    return true;
  };

  router.post("/kyc/register", kycSubmissionLimiter, async (req: Request, res: Response) => {
    try {
      const walletAddress = validateWalletAddress(req.body?.wallet_address, res);
      if (!walletAddress) return;

      const identityData = req.body?.identity_data;
      if (!identityData || typeof identityData !== "object") {
        return res.status(400).json({ success: false, error: "identity_data is required" });
      }

      if (!validateSignedWalletProof(walletAddress, req.body?.message, req.body?.signature, "KYC_REGISTRATION", res)) {
        return;
      }

      let user = await userHelpers.getUserByWallet(pool, walletAddress);
      if (!user) {
        user = await userHelpers.createUser(pool, { wallet_address: walletAddress });
      }
      if (!user || !user.id) {
        return res.status(500).json({ success: false, error: "Unable to create or load user" });
      }

      const identityHash = onboardingHelpers.deriveIdentityHash(identityData);
      const encrypted = onboardingHelpers.encryptKycPayload(identityData);
      // Store documents permanently for audit trail and duplicate verification
      await onboardingHelpers.createKycDocument(pool, user.id, encrypted.payload, encrypted.metadata, null);

      const duplicate = await onboardingHelpers.findKycIdentityByHash(pool, identityHash);
      if (!duplicate) {
        await onboardingHelpers.createKycIdentity(pool, user.id, identityHash, false);
        user = await userHelpers.updateUserByWallet(pool, walletAddress, {
          kyc_status: "KYC_VERIFIED",
        });
        return res.json({ success: true, status: user?.kyc_status, message: "KYC verified" });
      }

      if (duplicate.user_id !== user.id) {
        await userHelpers.updateUserByWallet(pool, walletAddress, {
          kyc_status: "PENDING_REVIEW",
        });
        await onboardingHelpers.createKycReviewTask(pool, user.id, identityHash, duplicate.user_id);
        return res.json({ success: true, status: "PENDING_REVIEW", message: "Duplicate identity detected; review required" });
      }

      // Duplicate for same user, preserve verified state if already verified.
      await userHelpers.updateUserByWallet(pool, walletAddress, {
        kyc_status: "KYC_VERIFIED",
      });
      return res.json({ success: true, status: "KYC_VERIFIED", message: "KYC already verified" });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(500).json({ success: false, error: message });
    }
  });

  router.get("/kyc/status/:address", statusCheckLimiter, async (req: Request, res: Response) => {
    try {
      const walletAddress = validateWalletAddress(getParam(req.params.address), res);
      if (!walletAddress) return;

      const user = await userHelpers.getUserByWallet(pool, walletAddress);
      if (!user || !user.id) {
        return res.status(404).json({ success: false, error: "User not found" });
      }

      const reviewTask = await onboardingHelpers.getKycReviewTaskByUser(pool, user.id);
      res.json({
        success: true,
        data: {
          kyc_status: user.kyc_status,
          review_task: reviewTask,
        },
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(500).json({ success: false, error: message });
    }
  });

  router.get("/kyc/document/:address", documentRetrievalLimiter, async (req: Request, res: Response) => {
    try {
      if (!requireAdmin(req, res)) return;
      const walletAddress = validateWalletAddress(getParam(req.params.address), res);
      if (!walletAddress) return;

      const user = await userHelpers.getUserByWallet(pool, walletAddress);
      if (!user || !user.id) {
        return res.status(404).json({ success: false, error: "User not found" });
      }

      const docRes = await pool.query(
        `SELECT encrypted_payload, encryption_metadata, created_at FROM kyc_documents WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [user.id]
      );

      if (docRes.rowCount === 0) {
        return res.status(404).json({ success: false, error: "No KYC document found" });
      }

      const { encrypted_payload, encryption_metadata, created_at } = docRes.rows[0];
      const decrypted = onboardingHelpers.decryptKycPayload(encrypted_payload, encryption_metadata);

      res.json({ success: true, document: { data: decrypted, created_at } });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(500).json({ success: false, error: message });
    }
  });

  router.post("/voucher/claim", voucherClaimLimiter, async (req: Request, res: Response) => {
    try {
      const walletAddress = validateWalletAddress(req.body?.wallet_address, res);
      if (!walletAddress) return;
      if (!validateSignedWalletProof(walletAddress, req.body?.message, req.body?.signature, "VOUCHER_CLAIM", res)) {
        return;
      }

      let user = await userHelpers.getUserByWallet(pool, walletAddress);
      if (!user) {
        try {
          user = await userHelpers.createUser(pool, { wallet_address: walletAddress });
        } catch (error) {
          // A parallel, valid claim may have created the wallet profile first.
          user = await userHelpers.getUserByWallet(pool, walletAddress);
          if (!user) throw error;
        }
      }
      if (!user?.id) {
        return res.status(500).json({ success: false, error: "Unable to create or load user" });
      }

      const existingVoucher = await onboardingHelpers.getVoucherIssuanceByUser(pool, user.id);
      if (existingVoucher) {
        return res.json({
          success: true,
          alreadyIssued: true,
          voucher: {
            payload: existingVoucher.voucher_payload,
            signature: existingVoucher.voucher_signature,
          },
        });
      }

      const identityHash = onboardingHelpers.deriveCommunityVoucherIdentityHash(walletAddress);
      const payload = {
        wallet_address: walletAddress,
        identity_hash: identityHash,
        voucher_type: "COMMUNITY_VOUCHER",
        issued_at: Math.floor(Date.now() / 1000),
      };
      const signature = await onboardingHelpers.signVoucherPayload(payload);
      const voucher = await onboardingHelpers.createVoucherIssuance(
        pool,
        user.id,
        identityHash,
        payload,
        signature
      );

      if (!voucher) {
        return res.status(500).json({ success: false, error: "Failed to create voucher issuance" });
      }

      return res.json({
        success: true,
        alreadyIssued: voucher.voucher_signature !== signature,
        voucher: {
          payload: voucher.voucher_payload,
          signature: voucher.voucher_signature,
        },
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(500).json({ success: false, error: message });
    }
  });

  router.get("/kyc/reviews/pending", async (req: Request, res: Response) => {
    try {
      if (!requireAdmin(req, res)) return;

      const result = await pool.query(`
        SELECT 
          rt.id as review_task_id,
          rt.user_id,
          rt.identity_hash,
          rt.status,
          rt.created_at,
          u.wallet_address,
          u.kyc_status,
          u.created_at as user_created_at,
          dup_u.wallet_address as duplicate_wallet_address
        FROM kyc_review_tasks rt
        LEFT JOIN users dup_u ON rt.duplicate_of_user_id = dup_u.id
        WHERE rt.status = 'PENDING'
        ORDER BY rt.created_at ASC
      `);

      res.json({ success: true, pending_reviews: result.rows });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(500).json({ success: false, error: message });
    }
  });

  router.get("/kyc/review/:address", async (req: Request, res: Response) => {
    try {
      if (!requireAdmin(req, res)) return;
      const walletAddress = validateWalletAddress(getParam(req.params.address), res);
      if (!walletAddress) return;

      const user = await userHelpers.getUserByWallet(pool, walletAddress);
      if (!user || !user.id) {
        return res.status(404).json({ success: false, error: "User not found" });
      }

      const reviewTask = await onboardingHelpers.getKycReviewTaskByUser(pool, user.id);
      res.json({ success: true, review_task: reviewTask });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(500).json({ success: false, error: message });
    }
  });

  router.post("/kyc/review/:address/approve", adminActionLimiter, async (req: Request, res: Response) => {
    const adminKey = String(req.headers["x-admin-api-key"] || "").trim();
    const ipAddress = req.ip || req.socket.remoteAddress || null;
    const userAgent = req.headers["user-agent"] || null;
    let walletAddress: string | null = null;
    let userId: string | null = null;

    try {
      if (!requireAdmin(req, res)) return;
      walletAddress = validateWalletAddress(getParam(req.params.address), res);
      if (!walletAddress) return;

      const user = await userHelpers.getUserByWallet(pool, walletAddress);
      if (!user || !user.id) {
        await onboardingHelpers.logAdminAction(
          pool, adminKey, 'APPROVE_KYC', null, walletAddress,
          ipAddress, userAgent, req.body, null, false, 'User not found'
        );
        return res.status(404).json({ success: false, error: "User not found" });
      }

      userId = user.id;
      const secondarySalt = req.body?.secondary_salt ? String(req.body.secondary_salt) : null;
      const reviewNotes = req.body?.review_notes ? String(req.body.review_notes) : undefined;
      const updatedUser = await onboardingHelpers.approveKycReview(pool, user.wallet_address, secondarySalt, reviewNotes);
      
      // Log successful approval
      await onboardingHelpers.logAdminAction(
        pool, adminKey, 'APPROVE_KYC', userId, walletAddress,
        ipAddress, userAgent,
        { secondary_salt: secondarySalt, review_notes: reviewNotes },
        { kyc_status: updatedUser?.kyc_status },
        true, null
      );

      res.json({ success: true, user: updatedUser });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      
      // Log failed approval
      await onboardingHelpers.logAdminAction(
        pool, adminKey, 'APPROVE_KYC', userId, walletAddress,
        ipAddress, userAgent, req.body, null, false, message
      );

      res.status(500).json({ success: false, error: message });
    }
  });

  router.post("/kyc/review/:address/reject", adminActionLimiter, async (req: Request, res: Response) => {
    const adminKey = String(req.headers["x-admin-api-key"] || "").trim();
    const ipAddress = req.ip || req.socket.remoteAddress || null;
    const userAgent = req.headers["user-agent"] || null;
    let walletAddress: string | null = null;
    let userId: string | null = null;

    try {
      if (!requireAdmin(req, res)) return;
      walletAddress = validateWalletAddress(getParam(req.params.address), res);
      if (!walletAddress) return;

      const user = await userHelpers.getUserByWallet(pool, walletAddress);
      if (!user || !user.id) {
        await onboardingHelpers.logAdminAction(
          pool, adminKey, 'REJECT_KYC', null, walletAddress,
          ipAddress, userAgent, req.body, null, false, 'User not found'
        );
        return res.status(404).json({ success: false, error: "User not found" });
      }

      userId = user.id;
      const reviewNotes = req.body?.review_notes ? String(req.body.review_notes) : undefined;
      const updatedUser = await onboardingHelpers.rejectKycReview(pool, user.wallet_address, reviewNotes);
      
      // Log successful rejection
      await onboardingHelpers.logAdminAction(
        pool, adminKey, 'REJECT_KYC', userId, walletAddress,
        ipAddress, userAgent,
        { review_notes: reviewNotes },
        { kyc_status: updatedUser?.kyc_status },
        true, null
      );

      res.json({ success: true, user: updatedUser });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      
      // Log failed rejection
      await onboardingHelpers.logAdminAction(
        pool, adminKey, 'REJECT_KYC', userId, walletAddress,
        ipAddress, userAgent, req.body, null, false, message
      );

      res.status(500).json({ success: false, error: message });
    }
  });

  return router;
}
