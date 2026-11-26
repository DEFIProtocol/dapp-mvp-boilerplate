# KYC & Community Voucher System - Security & Implementation Guide

## Overview

This document describes the retained KYC registration/review system and open wallet-based community voucher claims. The competency portal and its submission/result APIs have been retired. Historical competency database records remain for retention; the question set is preserved in [zReadMe/KYCompetencygate.md](zReadMe/KYCompetencygate.md).

## Table of Contents

1. [System Architecture](#system-architecture)
2. [Security Features](#security-features)
3. [KYC Registration](#kyc-registration)
4. [API Endpoints](#api-endpoints)
5. [Database Schema](#database-schema)
6. [Security Best Practices](#security-best-practices)
7. [Troubleshooting](#troubleshooting)

---

## System Architecture

### Independent Community, KYC, and Voucher Flows

```
┌─────────────────┐
│  Wallet Connect │
└────────┬────────┘
         │
         ▼
         ├──► Wallet profile creation (no competency or KYC gate; a dedicated join form is future work)
         ├──► Optional KYC registration ──► encrypted data and duplicate review
         └──► Signed wallet proof ──► community voucher claim (no KYC required)
```

### Key States

**KYC Status:**
- `UNVERIFIED` - Initial state
- `PENDING_REVIEW` - Duplicate identity detected, awaiting admin review
- `KYC_VERIFIED` - Identity verified for services that require KYC
- `KYC_REJECTED` - Identity rejected by admin

---

## Security Features

### 1. **Cryptographic Identity Hashing**

**Purpose:** Prevent duplicate registrations without storing raw PII

**Implementation:**
```typescript
// Identity hash uses HMAC-SHA256 with secret salt
const identityHash = crypto
  .createHmac('sha256', KYC_HASH_SECRET)
  .update(JSON.stringify(normalizedData))
  .digest('hex');
```

**Features:**
- Deterministic: Same identity data always produces same hash
- One-way: Cannot reverse hash to get original data
- Collision detection: Duplicate identities are flagged for review
- Secondary salt: Admin can approve duplicates with unique secondary salt

### 2. **AES-256-GCM Encryption**

**Purpose:** Protect sensitive KYC documents at rest

**Implementation:**
```typescript
// Encryption uses AES-256-GCM with random IV
const key = Buffer.from(KYC_AES_KEY, 'hex'); // 32 bytes
const iv = crypto.randomBytes(12); // 96-bit IV
const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
```

**Features:**
- Military-grade encryption (AES-256)
- Authenticated encryption (GCM mode prevents tampering)
- Unique IV per document
- GCM authentication detects tampering; retention and deletion are governed separately

### 3. **Wallet Signature Verification**

**Purpose:** Ensure all state-changing actions are authorized by wallet owner

**Implementation:**
```typescript
const payload = {
  action: "KYC_REGISTRATION",
  wallet_address: address.toLowerCase(),
  timestamp: Math.floor(Date.now() / 1000)
};
const message = JSON.stringify(payload);
const signature = await signMessageAsync({ message });
```

**Features:**
- Timestamp validation (5-minute window prevents replay attacks)
- Action-specific signatures
- Wallet address verification
- Prevents unauthorized submissions

### Retired Competency Gate

The former competency quiz, portal, answer evaluator, and competency submission/result endpoints are no longer active. Existing `competency_status` values and `competency_submissions` rows are retained in the database, but are not used to authorize community access or voucher claims. The archived question set remains in [zReadMe/KYCompetencygate.md](zReadMe/KYCompetencygate.md).

---

## KYC Registration

### Registration Flow

1. **Collect Identity Data**
   - Full name
   - Date of birth
   - Address
   - Government ID number
   - Other required fields

2. **Sign Submission**
   ```typescript
   const payload = {
     action: "KYC_REGISTRATION",
     wallet_address: address.toLowerCase(),
     timestamp: Math.floor(Date.now() / 1000)
   };
   const signature = await signMessageAsync({ 
     message: JSON.stringify(payload) 
   });
   ```

3. **Submit to Backend**
   - Data is encrypted with AES-256-GCM
   - Identity hash is generated
   - Duplicate check is performed

4. **Outcome**
   - **No Duplicate:** Instant verification → `KYC_VERIFIED`
   - **Duplicate Found:** Manual review required → `PENDING_REVIEW`
   - **Same User:** Re-verification → `KYC_VERIFIED`

### Duplicate Handling

**Scenario 1: First-time registration**
```
User A registers → No duplicate → KYC_VERIFIED
```

**Scenario 2: Duplicate identity (different wallet)**
```
User B registers with same identity as User A
→ Duplicate detected
→ Status: PENDING_REVIEW
→ Admin reviews and decides:
   - Approve with secondary salt (legitimate duplicate)
   - Reject (fraudulent attempt)
```

**Scenario 3: Re-registration (same wallet)**
```
User A registers again
→ Same identity, same wallet
→ Status: KYC_VERIFIED (preserved)
```

### Document Expiry

- KYC documents are encrypted and currently stored without an automatic expiry (`expires_at` is null)
- Apply the project's documented retention policy and purge process; do not assume an automatic cleanup job exists
- Identity hash remains for duplicate detection
- User status is preserved

---

## API Endpoints

### Public Endpoints

#### POST `/api/onboarding/kyc/register`
Register KYC information

**Request:**
```json
{
  "wallet_address": "0x...",
  "identity_data": {
    "full_name": "John Doe",
    "dob": "1990-01-01",
    "address": "123 Main St",
    "id_number": "ABC123"
  },
  "message": "{\"action\":\"KYC_REGISTRATION\",\"wallet_address\":\"0x...\",\"timestamp\":1234567890}",
  "signature": "0x..."
}
```

**Response:**
```json
{
  "success": true,
  "status": "KYC_VERIFIED",
  "message": "KYC verified"
}
```

#### GET `/api/onboarding/kyc/status/:address`
Get KYC status and review information

**Response:**
```json
{
  "success": true,
  "data": {
    "kyc_status": "KYC_VERIFIED",
    "review_task": null
  }
}
```

#### POST `/api/onboarding/voucher/claim`
Claim one community voucher per wallet. KYC and competency are not required. The request must include a fresh signed `VOUCHER_CLAIM` wallet message; the route creates a basic user profile if needed.

The EIP-712 domain and field layout remain unchanged. For new open claims, the legacy `identity_hash` field is a deterministic wallet-scoped bytes32 value and `voucher_type` is `COMMUNITY_VOUCHER`; this changes the field's semantics from KYC identity. Verify any deployed voucher consumer accepts these values before deploying the backend change.

**Request:**
```json
{
  "wallet_address": "0x...",
  "message": "{\"action\":\"VOUCHER_CLAIM\",\"wallet_address\":\"0x...\",\"timestamp\":1234567890}",
  "signature": "0x..."
}
```

**Response:**
```json
{
  "success": true,
  "voucher": {
    "payload": {
      "wallet_address": "0x...",
      "identity_hash": "0x...",
      "voucher_type": "COMMUNITY_VOUCHER",
      "issued_at": 1234567890
    },
    "signature": "0x..." // EIP-712 signature
  }
}
```

### Admin Endpoints

All admin endpoints require `x-admin-api-key` header.

#### GET `/api/onboarding/kyc/document/:address`
Retrieve decrypted KYC document for review

**Headers:**
```
x-admin-api-key: YOUR_ADMIN_KEY
```

**Response:**
```json
{
  "success": true,
  "document": {
    "data": {
      "full_name": "John Doe",
      "dob": "1990-01-01",
      // ... decrypted fields
    },
    "created_at": "2026-06-17T12:00:00Z"
  }
}
```

#### POST `/api/onboarding/kyc/review/:address/approve`
Approve a pending KYC review

**Request:**
```json
{
  "secondary_salt": "optional_unique_salt",
  "review_notes": "Approved - legitimate duplicate"
}
```

#### POST `/api/onboarding/kyc/review/:address/reject`
Reject a pending KYC review

**Request:**
```json
{
  "review_notes": "Rejected - fraudulent attempt"
}
```

---

## Database Schema

### kyc_documents
```sql
CREATE TABLE kyc_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  encrypted_payload BYTEA NOT NULL,
  encryption_metadata JSONB NOT NULL,
  expires_at TIMESTAMP,  -- 7 days from creation
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
```

### kyc_identities
```sql
CREATE TABLE kyc_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  identity_hash TEXT UNIQUE NOT NULL,
  is_secondary BOOLEAN DEFAULT FALSE,  -- True if approved with secondary salt
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
```

### kyc_review_tasks
```sql
CREATE TABLE kyc_review_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  identity_hash TEXT NOT NULL,
  duplicate_of_user_id UUID REFERENCES users(id),  -- Original user with this identity
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING',  -- PENDING, APPROVED, REJECTED
  review_notes TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  resolved_at TIMESTAMP
);
```

### competency_submissions (legacy; retained for historical records)
```sql
CREATE TABLE competency_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  answers JSONB NOT NULL,
  score INTEGER NOT NULL,
  passed BOOLEAN NOT NULL,
  submitted_at TIMESTAMP DEFAULT NOW()
);
```

### voucher_issuances
```sql
CREATE TABLE voucher_issuances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  identity_hash TEXT NOT NULL,
  voucher_payload JSONB NOT NULL,
  voucher_signature TEXT NOT NULL,  -- EIP-712 signature
  issued_at TIMESTAMP DEFAULT NOW(),
  UNIQUE (identity_hash),
  UNIQUE (user_id)
);
```

---

## Security Best Practices

### For Users

1. **Protect Your Wallet**
   - Never share private keys
   - Use hardware wallet for high-value operations
   - Verify all signature requests before approving

2. **KYC Data Privacy**
   - Only submit accurate information
   - Data is encrypted and auto-expires after 7 days
   - Identity hash prevents duplicate registrations

3. **Voucher Claims**
  - Verify the wallet-signature prompt and only sign a claim you initiated
  - Vouchers are issued once per wallet; wallet-level uniqueness is not proof of one-person-one-wallet

### For Administrators

1. **Secure Admin Credentials**
   - Store `ADMIN_API_KEY` securely
   - Rotate keys regularly
   - Use environment variables, never commit to code

2. **KYC Review Process**
   - Review duplicate cases carefully
   - Document decisions in review_notes
   - Use secondary salt for legitimate duplicates
   - Reject fraudulent attempts immediately

3. **Encryption Keys**
   - `KYC_AES_KEY`: 32-byte hex string for AES-256
   - `KYC_HASH_SECRET`: Secret for identity hashing
   - `KYC_VOUCHER_SIGNING_PRIVATE_KEY`: Private key for EIP-712 signatures
   - Store in secure environment variables
   - Never expose in logs or error messages

4. **Database Maintenance**
   - Implement cleanup job for expired documents (7 days)
   - Monitor for suspicious patterns
   - Regular backups of identity hashes
   - Audit logs for admin actions

### Environment Variables

```bash
# Required for KYC and voucher signing
KYC_AES_KEY=<64-char-hex-string>  # 32 bytes for AES-256
KYC_HASH_SECRET=<random-secret-string>
KYC_VOUCHER_SIGNING_PRIVATE_KEY=<ethereum-private-key>
ADMIN_API_KEY=<admin-api-key>

# Optional
VOUCHER_CHAIN_ID=84531  # Base Goerli
VOUCHER_CONTRACT_ADDRESS=0x...
```

---

## Troubleshooting

### Common Issues

#### Voucher claim returns an authorization error
**Cause:** The wallet proof is invalid, stale, or does not match the requested wallet.
**Solution:** Connect the intended wallet and sign a fresh `VOUCHER_CLAIM` message.

#### "Signed wallet message timestamp is outside the allowed window"
**Cause:** System clock is out of sync or signature is old  
**Solution:** Ensure system time is correct, regenerate signature

#### "Duplicate identity detected; review required"
**Cause:** Another wallet has registered with same identity data  
**Solution:** Wait for admin review, or contact support if legitimate

### Admin Operations

#### Manually Verify KYC
```sql
UPDATE users 
SET kyc_status = 'KYC_VERIFIED' 
WHERE wallet_address = '0x...';
```

#### Purge Expired Documents
```sql
DELETE FROM kyc_documents 
WHERE expires_at < NOW();
```

---

## Changelog

### v1.0.0 (Current)
- KYC registration and duplicate review remain active
- Competency portal, quiz routes, submission/result APIs, and evaluation are retired
- Historical competency database records are retained
- Voucher claims use signed wallets, are independent of KYC/competency, and are limited to one issuance per wallet

### Future Enhancements

1. **Admin Dashboard Improvements**
   - Visual KYC review interface
   - Bulk operations for review tasks
   - Analytics and reporting

2. **Enhanced Security**
   - Rate limiting on KYC submissions
   - CAPTCHA for bot prevention
   - IP whitelisting for admin operations

3. **User Experience**
   - Email notifications for status changes
   - Progress saving (partial quiz completion)
   - Mobile-optimized quiz interface

---

## Support

For issues or questions:
- Review this documentation
- Check the troubleshooting section
- Contact the admin team for KYC review issues
- Report bugs via `/reportbug` command

---

**Last Updated:** June 17, 2026  
**Version:** 1.0.0  
**Maintained by:** ironRelay Development Team
