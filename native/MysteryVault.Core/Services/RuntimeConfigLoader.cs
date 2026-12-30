namespace MysteryVault.Core.Services;

public sealed class RuntimeConfig
{
    public string TmdbReadAccessToken { get; init; } = string.Empty;
    public IReadOnlyDictionary<string, string> Values { get; init; } = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
}

public static class RuntimeConfigLoader
{
    public static RuntimeConfig Load(params string[] candidateEnvFiles)
    {
        var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        foreach (var path in candidateEnvFiles)
        {
            if (string.IsNullOrWhiteSpace(path) || !File.Exists(path))
                continue;

            foreach (var rawLine in File.ReadAllLines(path))
            {
                var line = rawLine.Trim();
                if (line.Length == 0 || line.StartsWith('#'))
                    continue;

                var sep = line.IndexOf('=');
                if (sep <= 0)
                    continue;

                var key = line[..sep].Trim();
                var val = line[(sep + 1)..].Trim();
                if (val.Length >= 2 && ((val.StartsWith('"') && val.EndsWith('"')) || (val.StartsWith('\'') && val.EndsWith('\''))))
                {
                    val = val[1..^1].Replace("\\\"", "\"").Replace("\\\\", "\\");
                }

                values[key] = val;
            }
        }

        // Environment variables override file values.
        var envToken = Environment.GetEnvironmentVariable("TMDB_API_READ_ACCESS_TOKEN")
            ?? Environment.GetEnvironmentVariable("TMDB_READ_TOKEN");

        if (!string.IsNullOrWhiteSpace(envToken))
        {
            values["TMDB_API_READ_ACCESS_TOKEN"] = envToken.Trim();
        }

        values.TryGetValue("TMDB_API_READ_ACCESS_TOKEN", out var token);
        return new RuntimeConfig
        {
            TmdbReadAccessToken = token ?? string.Empty,
            Values = values
        };
    }

    public static string GetDefaultUserDataDirectory()
    {
        var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        if (string.IsNullOrWhiteSpace(appData))
        {
            appData = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        }

        return Path.Combine(appData, "mystery-vault");
    }
}
