# Hosted handoff verification

## v0.2.0 release gate

The hosted handoff passed on November 28, 2026, on Gateway revision `keon-mcp-gateway--0000054` in the isolated profile `proj_cli_v020_handoff`. Distinct writer, reader, and owner enrollments performed the test. The writer recalled the private shard, the reader saw zero matches before approval, and the owner approved the writer's proposal. A fresh reader then recalled the derived shared shard. The two previous reader and owner test keys were rejected as revoked.

| Evidence | Reference |
| --- | --- |
| Private source shard | `87a9d790a1a4de0238b139600ce0b0d11598bc769195100636666f159c1350cd` |
| Writer proposal | `d8acd61d1f815c0d0c7c16660ee02ac9a929cfa9458fd5cd06a8e5404d25455e` |
| Owner disposition | `258e3c73638b115acd00ddd3bf1dfa356b682032016d022c1af77afc212e1d47` |
| Derived shared shard | `57f10fb72af77877651da20984cd66eec7ab19d38f9404fda791dc4333f0ee4a` |
| Reader recall event | `bce37dff9709cee6dea4dce9d6372064ddf2d678988c87ba8d358b0c1191d9a8` |

## Two-machine readiness gate · December 9, 2026

A Windows workstation staged and recalled the private decision `MARKER Cap retry attempts at two.` An Azure Linux job used its own reader credential for the same isolated project, `proj_cli_v020_handoff`. Both machines passed `gateway ready` and rejected an incompatible explicit project with exit 5. The owner had a third enrollment with the approval capability. The reader ran a fresh CLI process for each recall on the same Linux replica.

| Evidence from the completed run | Full reference |
| --- | --- |
| Marker | `kreadymxgc38dbb` |
| Writer's private source | `9f31ade0060a7c662274a5f87cde1e714bafd9bbd1cbb5a078bd5f6c421312da` |
| Writer's recall of that source | `af4a38026ce2243eab06baa8bc6d11ad7feacfb901c02d001e9a48f64b9092cb` |
| Pending writer proposal | `5a5ed309c52ac780e5aa71bc6725959158a4bbc12d2e61c4dae643c4ea8f9f59` |
| Reader recall at 2026-12-09T16:28:14.866Z, zero results | `b1aa52cce0b70e954a1f03e1e88a652a254c8469714fda712da1c711e5ebe176` |
| Owner disposition, approved | `2f90075217efa6ff637ec45f8594885a59748a5b7c3fc825e950e49854c82090` |
| Derived shared record | `c969dbc21f2505163f69857e71848954bc34d25b288e17a1a5a8eb1b31667b19` |
| Reader recall at 2026-12-09T16:31:06.329Z, one exact text and ID match | `12c95aba6e51ada0c03f00ddc6668b65faf1db3215f1458d09ecd3b39b9f4156` |

A separate owner session queried approved proposals filtered by the private source ID. The stored proposal contained the same approval action, disposition ID and derived record ID. The reader did not receive the private source in either recall. The proposal row identifies the writer. The approving identity was established by the distinct authenticated owner call.

On Opus’s review, we also sent one bounded search with the writer credential to a fresh, unassigned test profile. The Gateway returned HTTP 403 and `MCP_PROFILE_DENIED`. Its correlation ID `c4a138eceb6884f14bdd7f21f9bd1c13c` also appeared in the Gateway logs. No record payload was delivered.

The first attempt stopped on a reader error. Its recall process exited 1 before it could capture the post-approval result. The table covers a fresh decision and both reader observations from the successful run. A failed read counts as a failed check even when the service recovers on retry.

## Repeat on two machines

Use a build containing `gateway ready`. Give the writer and reader separate credentials bound to distinct actors and roles on one isolated project. Give the owner `curation.approve` on a third enrollment. On both machines, run `kontinuity gateway login` with that machine's credential, or use its provisioned environment and Gateway endpoint. Use a new single-word marker for each attempt.

1. **Check both machines.** Run `kontinuity --json --project PROJECT gateway ready` on each. Require exit 0, `ready: true` and the expected profile. Repeat with an incompatible explicit project and require a nonzero exit. A failed check includes a recovery message.
2. **Stage on the writer.** Run `kontinuity --json --project PROJECT gateway stage "MARKER Cap retry attempts at two."` and save the full `shard_id`. Run `kontinuity --json --project PROJECT gateway recall MARKER`. Check the private ID and exact text.
3. **Propose on the writer.** Submit `keon.cortex.curation.propose.v1` with `kind: lesson`, the private ID in `source_record_ids`, and the exact reviewed text in `content`. Keep the returned `proposal_id`. Leave it pending.
4. **Read on the second machine.** Run `kontinuity --json --project PROJECT gateway recall MARKER`. Require exit 0, a recall event ID and an empty `results` array. Stop if the read fails or returns a row.
5. **Approve on the owner enrollment.** Find the pending proposal via `keon.cortex.curation.list.v1` filtered by `source_record_id`, with `include_content: true`. Check its ID, source and text. Call `keon.cortex.curation.dispose.v1` with that `proposal_id` and `action: approve`. Save the disposition ID and `derived_shard_id`. Query the approved proposal again in a fresh session and compare both IDs.
6. **Read again on the same second machine.** Repeat the recall. Require one result with the exact reviewed text and the full derived ID from the disposition. Check that the private source ID is absent. If the read is empty, verify the proposal status, project and enrollment before repeating it.

The local synthetic demo and the platform matrix verify the release artifact independently of the hosted handoff. [Package verification run](https://github.com/Keon-Systems/keon-kontinuity-cli/actions/runs/45049637654)
