# TapLedger dual-ledger (personal/family) + account system self-test
$BASE = 'http://localhost:8421'
$ErrorActionPreference = 'Stop'
function Step($name) { Write-Host ""
    Write-Host "=== $name ===" -ForegroundColor Cyan }
function Hdr($t) { return @{ Authorization = "Bearer $($t)" } }
function PostJ($url, $hdr, $body) {
    $json = if ($body -is [string]) { $body } else { $body | ConvertTo-Json -Depth 5 }
    return Invoke-RestMethod $url -Method Post -Headers $hdr -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($json))
}

Step '1. health'
$h = Invoke-RestMethod "$BASE/api/health"
Write-Host "ok=$($h.ok)"

Step '2. register dad/mom (auto personal ledger)'
$dad = PostJ "$BASE/api/auth/register" @{} '{"username":"ledgerdad","password":"123456","displayName":"Dad"}'
$mom = PostJ "$BASE/api/auth/register" @{} '{"username":"ledgermom","password":"123456","displayName":"Mom"}'
Write-Host "dad personalLedgerId=$($dad.user.personalLedgerId) mom personalLedgerId=$($mom.user.personalLedgerId)"
if (-not $dad.user.personalLedgerId -or -not $mom.user.personalLedgerId) { throw 'register did not create personal ledger' }

Step '3. dad ledgers (only personal)'
$hdrDad = Hdr $dad.token
$led = Invoke-RestMethod "$BASE/api/ledgers" -Headers $hdrDad
Write-Host ($led.ledgers | ForEach-Object { "$($_.type):$($_.name):$($_.id)" }) -join ' | '
if ($led.ledgers.Count -ne 1) { throw 'expected 1 ledger after register' }

Step '4. dad create family ledger'
$family = PostJ "$BASE/api/family" $hdrDad '{"name":"MyHome"}'
$fid = $family.family.id
Write-Host "familyId=$fid"
if (-not $fid) { throw 'create family failed' }

Step '5. dad ledgers (personal + family = 2)'
$led2 = Invoke-RestMethod "$BASE/api/ledgers" -Headers $hdrDad
Write-Host ($led2.ledgers | ForEach-Object { "$($_.type):$($_.name):$($_.id)" }) -join ' | '
if ($led2.ledgers.Count -ne 2) { throw 'expected 2 ledgers after creating family' }

Step '6. mom join family'
$hdrMom = Hdr $mom.token
$joinBody = "{`"inviteCode`":`"$($family.family.inviteCode)`"}"
PostJ "$BASE/api/family/join" $hdrMom $joinBody | Out-Null
Write-Host 'mom joined ok'

Step '7. dad push record to family ledger'
$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$pushBody = @{
    ledgerId = $fid
    records = @(@{ uuid = 'rec-fam-0001'; amount = 25.5; category = 'food'; type = 'expense'; note = 'family lunch'; date = '2026-08-16'; timestamp = $now; reimbursable = 0; reimbursed = 0; updatedAt = $now; deleted = 0 })
} | ConvertTo-Json -Depth 5
$pushFam = PostJ "$BASE/api/sync/push" $hdrDad $pushBody
Write-Host "applied=$($pushFam.applied) rejected=$($pushFam.rejected)"
if ($pushFam.applied -ne 1) { throw 'family push failed' }

Step '8. mom pull family ledger sees record'
$pullBody = "{`"since`":0,`"ledgerId`":$fid}"
$pullFam = PostJ "$BASE/api/sync/pull" $hdrMom $pullBody
Write-Host "records=$($pullFam.changes.records.Count) note=$($pullFam.changes.records[0].note)"
if ($pullFam.changes.records.Count -lt 1) { throw 'family pull failed' }
if ($pullFam.changes.records[0].userId -ne $dad.user.id) { throw 'family pull lost creator userId' }
$momLedgers = Invoke-RestMethod "$BASE/api/ledgers" -Headers $hdrMom
$momFamily = $momLedgers.ledgers | Where-Object { $_.type -eq 'family' }
if ($momFamily.role -ne 'member') { throw 'mom should be a normal family member' }
Write-Host "member role=$($momFamily.role) creatorUserId=$($pullFam.changes.records[0].userId)"

Step '9. isolation: mom personal ledger pull is empty'
$momPersonal = Invoke-RestMethod "$BASE/api/ledgers" -Headers $hdrMom
$momPid = ($momPersonal.ledgers | Where-Object { $_.type -eq 'personal' }).id
$pullMom = PostJ "$BASE/api/sync/pull" $hdrMom "{`"since`":0,`"ledgerId`":$momPid}"
Write-Host "mom personal records=$($pullMom.changes.records.Count) (expect 0)"
if ($pullMom.changes.records.Count -ne 0) { throw 'isolation failed: family data leaked into personal' }

Step '10. unauthorized/inexistent ledger rejected'
$rejected = $false
try { PostJ "$BASE/api/sync/pull" $hdrMom "{`"since`":0,`"ledgerId`":99999}" | Out-Null } catch { $rejected = $true }
Write-Host "inexistent ledger rejected=$rejected"
if (-not $rejected) { throw 'inexistent ledger not rejected' }

$forbidden = $false
$forbiddenStatus = 0
try { PostJ "$BASE/api/sync/pull" $hdrMom "{`"since`":0,`"ledgerId`":$($dad.user.personalLedgerId)}" | Out-Null } catch {
    $forbiddenStatus = [int]$_.Exception.Response.StatusCode
    $forbidden = $forbiddenStatus -eq 403
}
Write-Host "dad personal ledger forbidden=$forbidden status=$forbiddenStatus"
if (-not $forbidden) { throw 'another member personal ledger was not rejected with 403' }

Step '11. missing ledgerId rejected'
$missed = $false
try { PostJ "$BASE/api/sync/pull" $hdrDad '{"since":0}' | Out-Null } catch { $missed = $true }
Write-Host "missing ledgerId rejected=$missed"
if (-not $missed) { throw 'missing ledgerId not rejected' }

Step '12. seq cursor: skewed client clock still reachable'
$basePull = PostJ "$BASE/api/sync/pull" $hdrMom "{`"sinceSeq`":0,`"ledgerId`":$fid}"
$baseSeq = $basePull.serverSeq
if ($null -eq $baseSeq) { throw 'server did not return serverSeq (seq protocol missing)' }
Write-Host "baseSeq=$baseSeq"

# 模拟手机时间慢 1 小时的成员推送：旧协议按 updated_at > since 会永久漏掉
$skewedAt = $now - 3600000
$skewPush = @{
    ledgerId = $fid
    records  = @(@{ uuid = 'rec-skew-0001'; amount = 12.5; category = 'food'; type = 'expense'; note = 'slow clock'; date = '2026-08-17'; timestamp = $skewedAt; reimbursable = 0; reimbursed = 0; updatedAt = $skewedAt; deleted = 0 })
} | ConvertTo-Json -Depth 5
$skewRes = PostJ "$BASE/api/sync/push" $hdrMom $skewPush
if ($skewRes.applied -ne 1) { throw 'skewed-clock push failed' }

# 旧时间戳模式（水位已过）确实看不到——复现原缺陷，证明测试前提成立
$legacyPull = PostJ "$BASE/api/sync/pull" $hdrDad "{`"since`":$now,`"ledgerId`":$fid}"
if (@($legacyPull.changes.records | Where-Object { $_.uuid -eq 'rec-skew-0001' }).Count -gt 0) {
    throw 'legacy timestamp pull unexpectedly saw skewed record (precondition broken)'
}
Write-Host 'legacy timestamp mode missed it as expected'

# 序号模式必须能拉到，且记账人正确
$seqPull = PostJ "$BASE/api/sync/pull" $hdrDad "{`"sinceSeq`":$baseSeq,`"ledgerId`":$fid}"
$skewRec = @($seqPull.changes.records | Where-Object { $_.uuid -eq 'rec-skew-0001' })
if ($skewRec.Count -ne 1) { throw 'seq pull missed skewed record' }
if ($skewRec[0].userId -ne $mom.user.id) { throw 'seq pull lost author of skewed record' }
Write-Host "seq pull recovered it, author=$($skewRec[0].userId)"

# 游标是增量的：同一 serverSeq 再拉为空；推新记录后只返回新增那条
$cursor = $seqPull.serverSeq
$emptyPull = PostJ "$BASE/api/sync/pull" $hdrDad "{`"sinceSeq`":$cursor,`"ledgerId`":$fid}"
if (@($emptyPull.changes.records).Count -ne 0) { throw 'seq cursor not incremental (expected empty)' }
$now2 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$newPush = @{
    ledgerId = $fid
    records  = @(@{ uuid = 'rec-seq-0002'; amount = 8; category = 'food'; type = 'expense'; note = 'after cursor'; date = '2026-08-18'; timestamp = $now2; reimbursable = 0; reimbursed = 0; updatedAt = $now2; deleted = 0 })
} | ConvertTo-Json -Depth 5
PostJ "$BASE/api/sync/push" $hdrDad $newPush | Out-Null
$nextPull = PostJ "$BASE/api/sync/pull" $hdrDad "{`"sinceSeq`":$cursor,`"ledgerId`":$fid}"
if (@($nextPull.changes.records | Where-Object { $_.uuid -eq 'rec-seq-0002' }).Count -ne 1) {
    throw 'seq cursor missed new record'
}
Write-Host "cursor $cursor -> new records=$(@($nextPull.changes.records).Count)"

Step '13. recurring record author forced to rule creator'
# 爸爸创建周期规则
$rulePush = @{
    ledgerId  = $fid
    recurring = @(@{ uuid = 'rule-rent-0001'; name = 'Rent'; amount = 3000; type = 'expense'; category = 'housing'; frequency = 'monthly'; dayOfWeek = 0; dayOfMonth = 1; monthOfYear = 1; note = ''; enabled = 1; lastGenerated = ''; updatedAt = $now; deleted = 0 })
} | ConvertTo-Json -Depth 5
$ruleRes = PostJ "$BASE/api/sync/push" $hdrDad $rulePush
if ($ruleRes.applied -ne 1) { throw 'rule push failed' }

# 模拟老客户端：妈妈的设备替爸爸的规则生成流水并以自己身份推送
$wrongPush = @{
    ledgerId = $fid
    records  = @(@{ uuid = 'rule-rent-0001@2026-12-01'; amount = 3000; category = 'housing'; type = 'expense'; note = 'Rent'; date = '2026-12-01'; timestamp = $now; reimbursable = 0; reimbursed = 0; updatedAt = $now; deleted = 0 })
} | ConvertTo-Json -Depth 5
$wrongRes = PostJ "$BASE/api/sync/push" $hdrMom $wrongPush
if ($wrongRes.applied -ne 1) { throw 'impersonated recurring push failed' }

$authorPull = PostJ "$BASE/api/sync/pull" $hdrDad "{`"sinceSeq`":0,`"ledgerId`":$fid}"
$rentRec = @($authorPull.changes.records | Where-Object { $_.uuid -eq 'rule-rent-0001@2026-12-01' })
if ($rentRec.Count -ne 1) { throw 'recurring record missing after pull' }
if ($rentRec[0].userId -ne $dad.user.id) {
    throw "recurring record author wrong: got $($rentRec[0].userId), expect $($dad.user.id)"
}
Write-Host "recurring author=$($rentRec[0].userId) (expect $($dad.user.id))"

Step '14. occurrence guard: template cannot overwrite an edited instance'
$nowEdit = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$editPush = @{
    ledgerId = $fid
    records  = @(@{ uuid = 'rule-rent-0001@2026-12-01'; amount = 2800; category = 'housing'; type = 'expense'; note = 'dad edited'; date = '2026-12-01'; timestamp = $nowEdit; reimbursable = 0; reimbursed = 0; updatedAt = $nowEdit; deleted = 0; manualEdit = 1 })
} | ConvertTo-Json -Depth 5
$editRes = PostJ "$BASE/api/sync/push" $hdrDad $editPush
if ($editRes.applied -ne 1) { throw 'edit push failed' }

$nowTemplate = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$templatePush = @{
    ledgerId = $fid
    records  = @(@{ uuid = 'rule-rent-0001@2026-12-01'; amount = 3000; category = 'housing'; type = 'expense'; note = 'Rent'; date = '2026-12-01'; timestamp = $nowTemplate; reimbursable = 0; reimbursed = 0; updatedAt = $nowTemplate; deleted = 0 })
} | ConvertTo-Json -Depth 5
$guardRes = PostJ "$BASE/api/sync/push" $hdrMom $templatePush
Write-Host "guarded=$($guardRes.guarded) applied=$($guardRes.applied) rejected=$($guardRes.rejected)"
if ($guardRes.guarded -lt 1) { throw 'template overwrite was not guarded' }

$afterGuard = PostJ "$BASE/api/sync/pull" $hdrDad "{`"sinceSeq`":0,`"ledgerId`":$fid}"
$occurrence = @($afterGuard.changes.records | Where-Object { $_.uuid -eq 'rule-rent-0001@2026-12-01' })
if ($occurrence.Count -ne 1) { throw 'occurrence missing after guard' }
if ($occurrence[0].amount -ne 2800 -or $occurrence[0].note -ne 'dad edited') {
    throw "template overwrote edited occurrence: amount=$($occurrence[0].amount) note=$($occurrence[0].note)"
}
Write-Host "occurrence preserved: amount=$($occurrence[0].amount) note=$($occurrence[0].note)"

$nowRealEdit = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$realEdit = @{
    ledgerId = $fid
    records  = @(@{ uuid = 'rule-rent-0001@2026-12-01'; amount = 3100; category = 'housing'; type = 'expense'; note = 'mom edited'; date = '2026-12-01'; timestamp = $nowRealEdit; reimbursable = 0; reimbursed = 0; updatedAt = $nowRealEdit; deleted = 0; manualEdit = 1 })
} | ConvertTo-Json -Depth 5
$realRes = PostJ "$BASE/api/sync/push" $hdrMom $realEdit
if ($realRes.applied -ne 1) { throw 'real edit was not applied' }
$afterReal = PostJ "$BASE/api/sync/pull" $hdrDad "{`"sinceSeq`":0,`"ledgerId`":$fid}"
$occurrence2 = @($afterReal.changes.records | Where-Object { $_.uuid -eq 'rule-rent-0001@2026-12-01' })
if ($occurrence2[0].amount -ne 3100 -or $occurrence2[0].note -ne 'mom edited') { throw 'real edit did not persist' }
Write-Host "real edit applied: amount=$($occurrence2[0].amount) note=$($occurrence2[0].note)"

Write-Host ""
Write-Host 'PASS: dual-ledger + account system self-test OK' -ForegroundColor Green