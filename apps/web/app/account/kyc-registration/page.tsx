"use client";

import { useRouter } from "next/navigation";
import { useAccount } from "wagmi";
import { useUser } from "../../src/contexts/UserContext";
import styles from "../ActionPage.module.css";

export default function KycRegistrationPage() {
  const router = useRouter();
  const { address, isConnected } = useAccount();
  const { user } = useUser();
  const isVerified = user?.kyc_status === "KYC_VERIFIED";

  return (
    <div className={styles.actionPageShell}>
      <div className={styles.actionCard}>
        <h1 className={styles.actionTitle}>KYC Registration</h1>
        <p className={styles.actionInfo}>
          {isVerified
            ? "Your identity verification is complete. KYC is separate from open community membership."
            : "KYC is optional and is not required to join the open community. Complete registration only if you need identity verification for a KYC-dependent service."}
        </p>
        <button
          className={styles.actionButton}
          onClick={() => router.push(isVerified ? "/account" : "/account/kyc-registration/start")}
        >
          {isVerified ? "Return to account" : "Open KYC registration"}
        </button>
        <p className={styles.actionNote}>
          {isConnected
            ? `Connected wallet: ${address}`
            : "Please connect your wallet from the header to begin KYC registration."}
        </p>
      </div>
    </div>
  );
}
