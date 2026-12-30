namespace MysteryVault.Core.Models;

public sealed record DnsProbeResult(
    string Domain,
    bool IsBlocked,
    IReadOnlyList<string> Addresses,
    string? Error = null);

public sealed record DnsVerificationReport(
    bool DohActive,
    string DohEndpoint,
    IReadOnlyList<DnsProbeResult> Probes,
    DateTimeOffset CheckedAtUtc);

public sealed record AdBlockDecision(
    bool ShouldBlock,
    string Reason);
