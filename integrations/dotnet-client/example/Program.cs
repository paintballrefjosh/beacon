// Offers two macros, prints the cues that play and the macros they ask for, and plays cues you type.
//   BEACON_TOKEN=... dotnet run -- http://127.0.0.1:8080

using Beacon;

var token = Environment.GetEnvironmentVariable("BEACON_TOKEN");
if (args.Length == 0 || string.IsNullOrEmpty(token))
{
    Console.Error.WriteLine("Usage: BEACON_TOKEN=<token> dotnet run -- <Beacon's address>");
    return 1;
}

await using var beacon = new BeaconClient(new Uri(args[0]), token);
beacon.ConnectionChanged += (up, reason) => Console.WriteLine(up ? "Connected" : $"Not connected: {reason}");
beacon.CueChanged += cue =>
    Console.WriteLine($"Cue {cue.CueNumber} {cue.CueName} {cue.Kind} by {cue.By?.DisplayName ?? "Beacon itself"}");
beacon.MacroRequested += run => Console.WriteLine($"Macro {run.Name}, for cue {run.CueNumber} {run.CueName}");
await beacon.SetMacrosAsync([new("next", "Next slide"), new("logo", "Show logo")]);
beacon.Start();

Console.WriteLine("Commands: list | go 1 | go 1 2.5 | back 1 | pause 1 | resume 1 | release 1 | quit");
while (Console.ReadLine() is { } line)
{
    var words = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
    try
    {
        BeaconCuelistState? state = null;
        switch (words)
        {
            case ["quit"]:
                return 0;
            case ["list"]:
                foreach (var list in await beacon.GetCuelistsAsync())
                {
                    Console.WriteLine($"{list.Number} {list.Name}: {string.Join(", ", (list.Cues ?? []).Select(c => $"{c.Number} {c.Name}"))}");
                }
                continue;
            case ["go", var list]: state = await beacon.GoAsync(list); break;
            case ["go", var list, var cue]: state = await beacon.GoToAsync(list, cue); break;
            case ["back", var list]: state = await beacon.BackAsync(list); break;
            case ["pause", var list]: state = await beacon.PauseAsync(list); break;
            case ["resume", var list]: state = await beacon.ResumeAsync(list); break;
            case ["release", var list]: state = await beacon.ReleaseAsync(list); break;
            default:
                Console.WriteLine("?");
                continue;
        }
        Console.WriteLine($"Now on cue {state?.ActiveCueNumber ?? "none"}");
    }
    catch (Exception error) when (error is BeaconException or HttpRequestException or TaskCanceledException)
    {
        Console.WriteLine($"Failed: {error.Message}");
    }
}
return 0;
