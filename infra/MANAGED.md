# Managed access assessment

**No hosted access or funding is enabled.** The local assessment checks whether a named pilot has evidence worth independent review. It cannot verify a conversation, identity, contract, processor claim, custody arrangement, invoice or kill switch. It has no network client, signer or approval command. No customer demand has been established by these tests.

A managed gateway would read the prompt before forwarding it to the seller. The customer would need to accept that reader, every additional processor, retention, limits, refunds and the precise funding model. Describe the route as processed by the gateway. Never offer buyer-to-seller end-to-end privacy for plaintext processed there.

## Evaluate evidence locally

Build the protocol package with `make build-packages`. Keep a private JSON file outside the checkout, owner-readable only, at most 256 KiB. Run one assessment per project.

```sh
node infra/managed-readiness.mjs --evidence "$PRIVATE_REVIEW_FILE"
node --test infra/managed-readiness.test.mjs
```

Exit 1 means blocked. Exit 0 means only that the recorded evidence is ready for a human review. Both results keep `hosted_allowed` and `funding_allowed` false. Output contains blocker codes and counts. The tool never prints supplied references or parsing errors, uploads data, signs a request or writes a file.

Use random, nonzero 32-byte references encoded as lowercase hex for every `*_ref` field and each processor's `ref`. Keep the private mapping to actual customer decisions and supporting records in the operator's authorized evidence store. Do not include names, contact details, prompts, files, provider credentials, personal wallet information, signatures or payment authorizations. Do not derive references from low-entropy identifiers. Extra fields are rejected.

## Version 1 fields

| Object | Required fields |
|---|---|
| Root | `version` equal to 1, `project_ref`, `model_set_ref`, `terms_ref`, positive integer `processor_revision`, `processors`, `customers`, `funding`, `owners`, `controls` |
| Each processor | Distinct `ref`, `role`, boolean `reads_plaintext`, nonnegative integer `retention_days`. Order is `gateway`, `seller`, then any `upstream` entries. Both first parties read plaintext. |
| Each customer | Distinct `customer_ref` and `consent_ref`, `purchase_intent_ref`, `requires_hosted` and `accepts_plaintext` true, `revoked` false, `accepted_at_unix`, `expires_at_unix`, `terms_digest` captured at consent |
| Funding | `kind` equal to `separate_managed_balance`, `account_ref`, `personal_delegation` false, `accounting_ref`, `refund_drill_ref`, `refunds_to_original_source` true, `cap_stroops`, `committed_stroops`, `held_stroops`, `unreconciled_stroops` |
| Owners | References under `custody`, `losses`, `compliance`, `operations`, `refunds` with an accountable owner for each function |
| Controls | `provider_terms_ref`, `compliance_review_ref`, `kill_switch_ref`, `stops_new_spend` and `preserves_exits` true, `reviewed_at_unix`, `expires_at_unix` |

Timestamps are positive whole UTC seconds. The current time must fall within each acceptance and review period, excluding the end. Money uses nonnegative integer decimal strings in USDC stroops. The cap must be positive and cover all committed and reserved amounts. Any unreconciled value blocks review.

Capture the result of the exported `consentDigest(row)` with the actual acceptance. It commits to the project, precise model set, written terms, ordered processor chain and revision, funding type and account, cap, delegation policy and refund destination policy. Changing those fields invalidates prior acceptance. Never regenerate a customer's stored digest just to pass a check. Retain revocations, resolve duplicate consent records and request fresh acceptance when terms change.

## Decision remains separate

Verify each purchase requirement and consent against its original evidence. Confirm the segregated account cannot spend from a personal wallet. Reconcile invoices, balances, pending holds, refunds and losses under independently reviewed controls. Rehearse stopping new work while paying existing vouchers and returning uncommitted funds. Resolve the [production decision](OPERATIONS.md#release-and-rollback) independently before considering an actual service.

Only [the test file](managed-readiness.test.mjs) contains synthetic evaluation inputs. Its passing cases grant no authority.
