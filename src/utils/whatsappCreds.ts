interface PairingCreds {
  registered?: boolean;
  account?: unknown;
}

/**
 * Vrai si le téléphone a validé l'association.
 *
 * Baileys ne passe `registered` à true que pour un code de couplage. Après un scan de QR code,
 * seul `account` (l'identité signée par le téléphone) en témoigne. `me` ne prouve rien : il est
 * rempli dès la demande du code, avant toute validation.
 */
export const isPairedWithPhone = (creds: PairingCreds): boolean =>
  creds.registered === true || Boolean(creds.account);
