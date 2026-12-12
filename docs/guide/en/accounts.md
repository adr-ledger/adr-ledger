---
title: Accounts and sign-in
nav: Accounts and sign-in
description: "How people sign in to the account console: e-mail and password, password reset, two-step verification (authenticator app and backup codes), Google sign-in, company single sign-on (Microsoft Entra ID, Okta, Google Workspace), and the sign-in rules a company admin can set."
group: start
order: 35
lede: The account console (the web pages for record accounts, AI agents, API keys and usage) offers four ways to sign in. This page explains each one, the rules a company admin can set, and step-by-step set-up of company single sign-on.
---

## Four ways to sign in {#methods}

| Method | For | What it needs |
|---|---|---|
| E-mail and password | Everyone | At least 10 characters; 5 wrong attempts in a row pause sign-in for 15 minutes |
| Google account | People who prefer signing in with Google | A Google account with a verified e-mail address |
| Company single sign-on | Companies that manage staff accounts centrally | The company's identity provider (the system that checks who an employee is); enterprise plan |
| Two-step verification (on top of any of the above) | Anyone who wants an extra lock, or whose company requires it | An authenticator app on a phone (Google Authenticator, Microsoft Authenticator and similar) |

API keys (used by the SDK to send records) are separate from console sign-in: changing a password or turning on two-step verification does not affect keys already issued.

## Signing up {#signup}

Production is an invitation-only pilot for now, so sign-up is **by invitation**. Only these addresses can create an account:

- addresses invited by a company member or by a counterparty (invitations last 7 days);
- addresses allowed by the ADR Ledger operator (they receive a "Your sign-up is ready" e-mail);
- employees whose address is in a verified domain of a company that set up single sign-on (created at their first sign-in, see [company single sign-on](#sso)).

To apply for a pilot, write to hello@adrledger.com. Other addresses see a note that sign-up is by invitation.

## Forgot password {#reset}

1. On the sign-in page choose "Forgot password?" and enter the account's e-mail address.
2. Open the e-mail and choose "Set a new password". The link **works once and expires in 30 minutes**; when several were requested, using one cancels the others.
3. Afterwards **every signed-in device is signed out**, and a "Your password was changed" notice is sent.

The page shows the same message whether or not the address has an account, so it cannot be used to find out who has one. At most 3 e-mails per address per hour. Accounts created through Google or single sign-on without a password can set their first password this way.

## Two-step verification {#two-step}

Once on, signing in needs the 6-digit number from an authenticator app in addition to the password (or Google, or single sign-on). A leaked password alone is no longer enough.

**Turning it on** (console → "Account security" → "Turn on two-step verification"):

1. Enter the current password.
2. Scan the QR code with the authenticator app; if scanning is not possible, choose "enter a set-up key" in the app and type the key shown.
3. Enter the 6-digit number the app shows.
4. **10 backup codes** appear (for example `abcd-2345`), shown only this once. Keep them in a password manager or print them.

**Lost phone**: at the second sign-in step choose "Use a backup code" and enter one. Each code works once; using one sends a notice with the number left. When few are left, generate new ones under "Account security" (all old ones stop working). If all 10 are used and the phone is gone, the company owner should contact hello@adrledger.com.

**Rules**

- The phone's clock may be up to 30 seconds off; each 6-digit number is accepted only once (a number someone saw over your shoulder cannot be reused).
- The second step must be completed within 5 minutes; wrong numbers count together with wrong passwords, and 5 in a row pause sign-in for 15 minutes.
- Turning it off and generating new backup codes need the password and a code, and send a notice.
- The authenticator key is stored encrypted; backup codes are stored only as one-way hashes.

## Google sign-in {#google}

Choose "Sign in with Google" and pick an account at Google.

- **First use, no account for that address yet**: during the invitation-only period the address must meet the [sign-up](#signup) conditions; the account is then created without a password (set one later with "Forgot password" if needed).
- **The address already has an account**: accounts are never merged automatically. The page asks for **that account's password** (plus a code when two-step verification is on); only then are they linked, and a notice titled "A sign-in method was added" is sent.
- Signed-in users can also link Google under "Account security" → "Link a Google account".
- The Google account's e-mail address must be verified by Google.
- If your company requires "single sign-on only", Google sign-in is refused.

## Company single sign-on {#sso}

Staff sign in with the company's own account system; IT creates and disables accounts in one place. ADR Ledger works with identity providers that use **OpenID Connect** (a widely used sign-in standard, OIDC for short), such as Microsoft Entra ID (formerly Azure AD), Okta and Google Workspace. The other common standard, SAML, is not supported in this version and can be added when needed.

This is an **enterprise plan** feature. The settings are under console → "Sign-in & security", for the company's owners and admins.

### Step 1: create an application at the identity provider {#sso-idp}

The console shows a **redirect URL** (like `https://…/v1/account/oidc/callback`); paste it where the steps below say so. You end up with three values: the **issuer URL**, the **client ID** and the **client secret**.

**Microsoft Entra ID**

1. Microsoft Entra admin center → "Applications" → "App registrations" → "New registration".
2. Name "ADR Ledger"; supported account types "Accounts in this organizational directory only"; redirect URI platform "Web", paste the redirect URL → "Register".
3. On "Overview" copy the "Application (client) ID" = client ID, and note the "Directory (tenant) ID".
4. "Certificates & secrets" → "New client secret", copy the "Value" = client secret (it is hidden once you leave the page).
5. "Token configuration" → "Add optional claim" → token type "ID" → tick `email`.
6. Issuer URL: the address below, with the Directory (tenant) ID in place of `<tenant-id>`.

```
https://login.microsoftonline.com/<tenant-id>/v2.0
```

**Okta**

1. Okta Admin Console → "Applications" → "Create App Integration" → "OIDC - OpenID Connect" and "Web Application".
2. Paste the redirect URL into "Sign-in redirect URIs"; under "Assignments" assign the people or groups who may use it → save.
3. On "General" copy the "Client ID" and "Client secret".
4. Issuer URL: your Okta domain, for example `https://yourcompany.okta.com`. With a custom authorization server, use its issuer instead, for example:

```
https://yourcompany.okta.com/oauth2/default
```

**Google Workspace**

1. Google Cloud console → choose (or create) a company project → "APIs & Services" → "OAuth consent screen", user type **Internal** (only the company's Workspace accounts can use it).
2. "Credentials" → "Create credentials" → "OAuth client ID" → application type "Web application"; paste the redirect URL into "Authorized redirect URIs".
3. Copy the "Client ID" and "Client secret".
4. Issuer URL: `https://accounts.google.com`. ADR Ledger also checks the company domain Google reports, so a personal Google account registered with a company address cannot sign in.

Enter the three values under "Sign-in & security" → "Company single sign-on" → "Save and test". ADR Ledger contacts the issuer URL first and saves only if it answers correctly; the client secret is stored encrypted and never shown again.

### Step 2: verify the company e-mail domain {#sso-domain}

Only addresses in a **verified domain** can use company single sign-on, so no other company can claim your domain.

1. Add the domain (for example `example.com`) under "Company e-mail domains".
2. The page shows a DNS TXT record (DNS is the domain's settings table; a TXT record holds free text): name `_adrl-verify.example.com`, value `adrl-domain-verification=…`. Ask IT to add it to the domain's DNS.
3. Come back and choose "Verify". DNS changes can take minutes to hours to appear; if the record is not found yet, try again later.

A domain can be verified by one company only. After verification the TXT record may stay (recommended) or be removed.

### Step 3: staff sign in {#sso-login}

Staff choose "Company single sign-on" on the sign-in page and enter their company e-mail; they are taken to the company's sign-in page and then back to the console.

- **First sign-in**: they join the company automatically with the lowest role, read-only; an owner can change it under "Members".
- **The address already has a password account**: as with Google, never merged automatically; the first time, the account password confirms the link.
- A member the company removed is not added back by signing in again.
- If the company returns to the free plan, single sign-on stops at once.

### Step 4 (optional): single sign-on only {#sso-enforce}

When on:

- addresses in a verified domain **can no longer sign in with a password or Google**; the sign-in page points to company single sign-on (decided by domain alone, so it reveals nothing about whether an address has an account);
- company members whose address is outside the company domain (for example outside consultants) are also asked to use single sign-on after a correct password;
- sessions signed in before the switch cannot see the company's data and are guided to sign in again through single sign-on.

So that nobody locks themselves out, the admin who turns it on **must have signed in through company single sign-on first**. If the identity provider fails and nobody can sign in, the company owner should contact hello@adrledger.com; the operator can switch the rule off temporarily.

## Company requires two-step verification {#require-two-step}

With "Every member must turn on two-step verification" ticked under "Sign-in & security", members without it are taken to "Account security" after signing in and cannot see the company's data until they turn it on. The admin who sets this must have it on first. Members who come through company single sign-on are exempt; the company's identity provider decides how strong their sign-in is.

## Notices {#mail}

These changes send an e-mail to the account's address (sender `no-reply@adrledger.com`, Chinese and English, no tracking images): e-mail confirmation, password reset, password changed, member and counterparty invitations, two-step verification on / off / new backup codes / backup code used, sign-in method added. If you get a notice for something you did not do, reset your password right away and review "Account security".

## Error codes {#errors}

The console API (`/v1/account/*`, full list in the [API reference](api.md)) answers sign-in problems with:

| Code | HTTP | Meaning |
|---|---|---|
| `invalid_credentials` | 401 | E-mail or password is incorrect |
| `account_locked` | 423 | Too many failed attempts; paused for 15 minutes (`Retry-After` header) |
| `mfa_invalid_code` | 401 | Wrong two-step code or backup code (`details.attempts_left`) |
| `mfa_challenge_invalid` | 401 | The second step expired or was used; sign in again |
| `mfa_required` | 403 | The company requires two-step verification; turn it on first |
| `sso_required` | 403 | Company single sign-on is required |
| `signup_closed` | 403 | Sign-up is by invitation and this address has not been invited |
| `token_used` / `token_expired` | 410 | The reset link was already used / has expired |
| `rate_limited` | 429 | Too many attempts; try again later |
| `domain_unverified` | 400 | The domain's DNS TXT record was not found yet |
| `domain_taken` | 409 | Another company has already verified this domain |
| `plan_required` | 403 | Company single sign-on is part of the enterprise plan |
