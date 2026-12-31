// A small client for the Beacon lighting API. Copy this file into your app; it needs .NET 9 or
// later and no packages. See README.md next to it.

using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;

namespace Beacon;

/// <summary>Which way triggers go between this app and Beacon.</summary>
[Flags]
public enum BeaconDirection
{
    Off = 0,
    /// <summary>This app plays cues in Beacon.</summary>
    Send = 1,
    /// <summary>This app hears about cues in Beacon.</summary>
    Receive = 2,
    Both = Send | Receive,
}

/// <summary>Who did something in Beacon: a person, an API token or a device.</summary>
public sealed record BeaconActor(string Kind, string Id, string DisplayName, string Via);

/// <summary>
/// A cue started, completed its fade, or was released. <c>By</c> is null when Beacon went on by
/// itself, such as a follow.
/// </summary>
public sealed record BeaconCueEvent(
    string Kind, string CuelistId, string CueId, string? CueNumber, string? CueName, double At,
    BeaconActor? By)
{
    [JsonIgnore] public bool Started => Kind == "started";
    [JsonIgnore] public bool Completed => Kind == "completed";
    [JsonIgnore] public bool Released => Kind == "released";
}

/// <summary>Where a cuelist is after a command. No active cue means it is not playing.</summary>
public sealed record BeaconCuelistState(
    string CuelistId, string? ActiveCueId, string? ActiveCueNumber, bool Paused = false);

public sealed record BeaconCuelist(
    string Id, int Number, string Name, IReadOnlyList<BeaconCue>? Cues = null);

public sealed record BeaconCue(string Id, string Number, string? Name);

/// <summary>
/// Something your app can do for a cue. Keep the id when you rename it. Beacon lists macros in the order
/// you give them; everything but the id and name only helps people choose.
/// </summary>
public sealed record BeaconMacro(string Id, string Name)
{
    /// <summary>Longest <see cref="Image"/> that Beacon takes, in characters.</summary>
    public const int MaxImage = 4096;

    /// <summary>Macros with the same group are listed together, such as the slides of one song.</summary>
    public string? Group { get; init; }
    /// <summary>Shown under the name, and searched. At most 500 characters.</summary>
    public string? Description { get; init; }
    /// <summary>
    /// A small PNG, JPEG or WebP picture as a data address: "data:image/jpeg;base64,...". When a list gets
    /// too long to send, the client leaves out the pictures at its end.
    /// </summary>
    public string? Image { get; init; }
    /// <summary>False: it is kept for the cues that have it, but can't be added to more of them now.</summary>
    public bool? Available { get; init; }
}

/// <summary>A cue that runs one of your macros. The show need not be the open one.</summary>
public sealed record BeaconMacroUse(string Id, string ShowId, string CuelistId, string CueId);

/// <summary>
/// A list of cues to choose from is out of date. No show means none is open; no cuelists means all of them.
/// </summary>
public sealed record BeaconCuelistsChange(string? ShowId, IReadOnlyList<string>? CuelistIds);

/// <summary>A cue asks your app to run one of its macros.</summary>
public sealed record BeaconMacroRun(
    string Id, string Name, string CuelistId, string CueId, string CueNumber, string CueName, double At);

/// <summary>Beacon refused a request. <c>Code</c> is for example NOT_FOUND or SHOW_LOCKED.</summary>
public sealed class BeaconException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
    /// <summary>Beacon's time, when it refused a request for coming too late.</summary>
    internal long? BeaconTime { get; init; }
}

/// <summary>
/// Plays cues in Beacon and hears when cues play. Cuelists and cues are named by id or by number.
/// Events are raised on a background thread.
/// </summary>
public sealed class BeaconClient : IAsyncDisposable
{
    private static readonly TimeSpan[] RetryDelays =
        [TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(2), TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(10)];
    private static readonly TimeSpan ConnectTimeout = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan AnswerTimeout = TimeSpan.FromSeconds(5);
    private const int MaxAnnouncement = 1000 * 1000; // bytes; Beacon takes 1 MiB

    private readonly HttpClient _http;
    private readonly Uri _socketUri;
    private readonly string _token;
    private readonly CancellationTokenSource _stop = new();
    private Task? _listening;
    private volatile BeaconMacro[]? _macros;
    private long _clock = NoClock; // Beacon's clock minus this computer's running time, in milliseconds
    private const long NoClock = long.MinValue;

    /// <param name="server">Beacon's address, such as http://192.168.1.20:8080</param>
    /// <param name="token">An API token made for this app only (Admin, API Tokens).</param>
    public BeaconClient(Uri server, string token, BeaconDirection direction = BeaconDirection.Both)
    {
        _token = token;
        Direction = direction;
        var api = new Uri(server, "/api/v1/");
        _http = new HttpClient { BaseAddress = api, Timeout = AnswerTimeout };
        _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        _socketUri = new UriBuilder(new Uri(api, "ws"))
        {
            Scheme = api.Scheme == Uri.UriSchemeHttps ? "wss" : "ws",
        }.Uri;
    }

    /// <summary>Can be changed at any time.</summary>
    public BeaconDirection Direction { get; set; }

    /// <summary>Whether this app is hearing about cues right now.</summary>
    public bool Connected { get; private set; }

    /// <summary>
    /// A cue did something. Cues this app played itself are left out, so two apps that trigger each
    /// other do not go round in circles.
    /// </summary>
    public event Action<BeaconCueEvent>? CueChanged;

    /// <summary>
    /// A cue asks for one of the macros you offered with <see cref="SetMacrosAsync"/>. A cue this app
    /// played itself does not.
    /// </summary>
    public event Action<BeaconMacroRun>? MacroRequested;

    /// <summary>
    /// Cuelists or cues were made, deleted, renamed or renumbered, a cue's macros changed, or another show
    /// opened. Raised whatever the <see cref="Direction"/>. Beacon 0.35 and older do not tell.
    /// </summary>
    public event Action<BeaconCuelistsChange>? CuelistsChanged;

    /// <summary>
    /// What Beacon's own setting allows, seen from this app: with Send it may play cues. Raised on connecting
    /// and when somebody changes it. Beacon 0.35 and older do not tell.
    /// </summary>
    public event Action<BeaconDirection>? AllowedChanged;

    /// <summary>
    /// The connection came up (true), or was lost or could not be made (false, with the reason).
    /// Beacon does not repeat what happened in between.
    /// </summary>
    public event Action<bool, string?>? ConnectionChanged;

    /// <summary>
    /// One of your own handlers of <see cref="CueChanged"/>, <see cref="MacroRequested"/>,
    /// <see cref="CuelistsChanged"/> or <see cref="AllowedChanged"/> failed.
    /// </summary>
    public event Action<Exception>? HandlerFailed;

    // ---- playing ---------------------------------------------------------------------------------
    // Each returns null, and does nothing, while Direction does not include Send. A failed request is
    // not repeated: a GO that arrives late is worse than one that does not arrive. For the same reason
    // Beacon refuses one that reaches it more than `within` after you asked (5 seconds if you do not say),
    // and the call then ends with TaskCanceledException. Beacon 0.35 and older may still play it.

    /// <summary>Play the next cue.</summary>
    public Task<BeaconCuelistState?> GoAsync(
        string cuelist, TimeSpan? within = null, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/go", within, cancel);

    /// <summary>Play one cue.</summary>
    public Task<BeaconCuelistState?> GoToAsync(
        string cuelist, string cue, TimeSpan? within = null, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/cues/{Esc(cue)}/go", within, cancel);

    /// <summary>Go back to the previous cue.</summary>
    public Task<BeaconCuelistState?> BackAsync(
        string cuelist, TimeSpan? within = null, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/back", within, cancel);

    /// <summary>Hold a running fade. Does nothing when nothing is moving.</summary>
    public Task<BeaconCuelistState?> PauseAsync(
        string cuelist, TimeSpan? within = null, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/pause", within, cancel);

    public Task<BeaconCuelistState?> ResumeAsync(
        string cuelist, TimeSpan? within = null, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/resume", within, cancel);

    /// <summary>Fade the cuelist out.</summary>
    public Task<BeaconCuelistState?> ReleaseAsync(
        string cuelist, TimeSpan? within = null, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/release", within, cancel);

    // ---- reading ---------------------------------------------------------------------------------

    /// <summary>The cuelists of the open show with their cues, to choose from in your app.</summary>
    public async Task<IReadOnlyList<BeaconCuelist>> GetCuelistsAsync(CancellationToken cancel = default)
    {
        using var response = await _http.GetAsync("cuelists?include=cues&fields=id,number,name", cancel).ConfigureAwait(false);
        return await ReadAsync(response, BeaconJson.Default.BeaconCuelistArray, cancel).ConfigureAwait(false);
    }

    /// <summary>
    /// The cues, in every show, that run one of your macros: keep offering those. Null when Beacon is too old
    /// to tell (0.35).
    /// </summary>
    public async Task<IReadOnlyList<BeaconMacroUse>?> GetMacrosInUseAsync(CancellationToken cancel = default)
    {
        using var response = await _http.GetAsync("apps/me/macros-in-use", cancel).ConfigureAwait(false);
        if (response.StatusCode == HttpStatusCode.NotFound) return null;
        return await ReadAsync(response, BeaconJson.Default.BeaconMacroUseArray, cancel).ConfigureAwait(false);
    }

    // ---- macros ------------------------------------------------------------------------------------

    /// <summary>
    /// Offer your macros, to choose from in Beacon's Edit cue dialog. Call it before
    /// <see cref="Start"/> and again when they change; the client repeats it after reconnecting.
    /// </summary>
    public async Task SetMacrosAsync(IEnumerable<BeaconMacro> macros, CancellationToken cancel = default)
    {
        _macros = Fit([.. macros]);
        if (Connected) await AnnounceAsync(cancel).ConfigureAwait(false);
    }

    /// <summary>The macros without the pictures that would make the list too long to send.</summary>
    private static BeaconMacro[] Fit(BeaconMacro[] macros)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(new Announcement(macros), BeaconJson.Default.Announcement).Length;
        for (var i = macros.Length - 1; i >= 0 && bytes > MaxAnnouncement; i--)
        {
            if (macros[i].Image is not { } image) continue;
            bytes -= image.Length;
            macros[i] = macros[i] with { Image = null };
        }
        return macros;
    }

    private async Task AnnounceAsync(CancellationToken cancel)
    {
        if (_macros is not { } macros) return;
        using var response = await _http.PostAsJsonAsync(
            "commands/app.announce", new Announcement(macros), BeaconJson.Default.Announcement, cancel)
            .ConfigureAwait(false);
        await ReadAsync(response, BeaconJson.Default.AnnounceResult, cancel).ConfigureAwait(false);
    }

    // ---- hearing about cues ------------------------------------------------------------------------

    /// <summary>Connect, and keep reconnecting until the client is disposed.</summary>
    public void Start() => _listening ??= Task.Run(ListenAsync);

    public async ValueTask DisposeAsync()
    {
        await _stop.CancelAsync().ConfigureAwait(false);
        if (_listening is not null) await _listening.ConfigureAwait(false);
        _http.Dispose();
        _stop.Dispose();
    }

    private async Task ListenAsync()
    {
        var failures = 0;
        while (!_stop.IsCancellationRequested)
        {
            string reason;
            try
            {
                using var socket = new ClientWebSocket();
                var me = await ConnectAsync(socket).ConfigureAwait(false);
                failures = 0;
                SetConnected(true, null);
                reason = await ReceiveAsync(socket, me).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (_stop.IsCancellationRequested)
            {
                break;
            }
            catch (OperationCanceledException)
            {
                reason = "Beacon did not answer in time";
            }
            catch (Exception error) when (error is WebSocketException or HttpRequestException
                or BeaconException or JsonException or IOException)
            {
                reason = error.Message;
            }
            // Also reports the first failure, when there was no connection to lose.
            if (Connected || failures == 0) SetConnected(false, reason);
            var delay = RetryDelays[Math.Min(failures++, RetryDelays.Length - 1)];
            try
            {
                await Task.Delay(delay, _stop.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
        Connected = false; // no event: the app itself is closing the client
    }

    /// <summary>Sign in and subscribe. Returns this token's own id.</summary>
    private async Task<string> ConnectAsync(ClientWebSocket socket)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(_stop.Token);
        limit.CancelAfter(ConnectTimeout);

        using var response = await _http.GetAsync("auth/me", limit.Token).ConfigureAwait(false);
        var me = await ReadAsync(response, BeaconJson.Default.Me, limit.Token).ConfigureAwait(false);
        await AnnounceAsync(limit.Token).ConfigureAwait(false);
        await ReadClockAsync(limit.Token).ConfigureAwait(false);

        socket.Options.SetRequestHeader("Authorization", $"Bearer {_token}");
        // Notice a cable that was pulled, or a computer that went to sleep.
        socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(5);
        socket.Options.KeepAliveTimeout = TimeSpan.FromSeconds(10);
        await socket.ConnectAsync(_socketUri, limit.Token).ConfigureAwait(false);
        await socket.SendAsync(
            """{"type":"subscribe","id":"cues","topics":["cue.events","macros"]}"""u8.ToArray(),
            WebSocketMessageType.Text, true, limit.Token).ConfigureAwait(false);
        // Apart, because an older Beacon refuses these.
        await socket.SendAsync(
            """{"type":"subscribe","id":"notices","topics":["cuelists.changed","app.changed"]}"""u8.ToArray(),
            WebSocketMessageType.Text, true, limit.Token).ConfigureAwait(false);
        return me.Actor.Id;
    }

    /// <summary>
    /// Learn what time it is for Beacon, whose clock may differ from this computer's, to say until when a
    /// play command is wanted.
    /// </summary>
    private async Task ReadClockAsync(CancellationToken cancel)
    {
        var asked = Environment.TickCount64;
        using var response = await _http.PostAsJsonAsync(
            "commands/system.ping", new PingInput(), BeaconJson.Default.PingInput, cancel).ConfigureAwait(false);
        var ping = await ReadAsync(response, BeaconJson.Default.Ping, cancel).ConfigureAwait(false);
        SetClock(ping.ServerTime.ToUnixTimeMilliseconds(), asked);
    }

    private void SetClock(long beaconTime, long asked) =>
        Interlocked.Exchange(ref _clock, beaconTime - (asked + Environment.TickCount64) / 2);

    /// <summary>Pass on cue events until the connection ends; returns why it did.</summary>
    private async Task<string> ReceiveAsync(ClientWebSocket socket, string me)
    {
        var buffer = new byte[8192];
        using var message = new MemoryStream();
        while (true)
        {
            var part = await socket.ReceiveAsync(buffer, _stop.Token).ConfigureAwait(false);
            if (part.MessageType == WebSocketMessageType.Close)
            {
                return socket.CloseStatusDescription is { Length: > 0 } why ? why : "Beacon closed the connection";
            }
            message.Write(buffer, 0, part.Count);
            if (!part.EndOfMessage) continue;
            using var json = JsonDocument.Parse(message.GetBuffer().AsMemory(0, (int)message.Length));
            Handle(json.RootElement, me);
            message.SetLength(0);
        }
    }

    private void Handle(JsonElement message, string me)
    {
        var type = message.GetProperty("type").GetString();
        if (type == "error")
        {
            if (message.TryGetProperty("id", out var id) && id.GetString() == "notices") return; // an older Beacon
            var error = message.GetProperty("error").Deserialize(BeaconJson.Default.ErrorDetail);
            throw new BeaconException(error?.Code ?? "INTERNAL", error?.Message ?? "Beacon refused the connection");
        }
        if (type != "event") return;
        var topic = message.GetProperty("topic").GetString();
        // Notices are not triggers, so they come whatever the direction.
        if (topic is "macros" or "cue.events" && !Direction.HasFlag(BeaconDirection.Receive)) return;
        var data = message.GetProperty("data");
        try
        {
            if (topic == "macros")
            {
                if (data.Deserialize(BeaconJson.Default.BeaconMacroRun) is { } run) MacroRequested?.Invoke(run);
            }
            else if (topic == "cue.events")
            {
                var cue = data.Deserialize(BeaconJson.Default.BeaconCueEvent);
                if (cue is not null && cue.By?.Id != me) CueChanged?.Invoke(cue);
            }
            else if (topic == "cuelists.changed")
            {
                if (data.Deserialize(BeaconJson.Default.BeaconCuelistsChange) is { } change) CuelistsChanged?.Invoke(change);
            }
            else if (topic == "app.changed")
            {
                AllowedChanged?.Invoke(data.GetProperty("direction").GetString() switch
                {
                    // Beacon says it from its own side.
                    "send" => BeaconDirection.Receive,
                    "receive" => BeaconDirection.Send,
                    "off" => BeaconDirection.Off,
                    _ => BeaconDirection.Both,
                });
            }
        }
        catch (Exception error)
        {
            HandlerFailed?.Invoke(error);
        }
    }

    private void SetConnected(bool connected, string? reason)
    {
        Connected = connected;
        ConnectionChanged?.Invoke(connected, reason);
    }

    // ---- requests ----------------------------------------------------------------------------------

    private async Task<BeaconCuelistState?> PlayAsync(string path, TimeSpan? within, CancellationToken cancel)
    {
        if (!Direction.HasFlag(BeaconDirection.Send)) return null;
        var end = Environment.TickCount64 + (long)(within ?? AnswerTimeout).TotalMilliseconds;
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        for (var again = false; ; again = true)
        {
            var asked = Environment.TickCount64;
            limit.CancelAfter(TimeSpan.FromMilliseconds(Math.Max(0, end - asked)));
            var clock = Interlocked.Read(ref _clock);
            var until = clock == NoClock ? "" : string.Create(CultureInfo.InvariantCulture, $"?expiresAt={end + clock}");
            using var response = await _http.PostAsync(path + until, null, limit.Token).ConfigureAwait(false);
            try
            {
                return await ReadAsync(response, BeaconJson.Default.BeaconCuelistState, limit.Token).ConfigureAwait(false);
            }
            // Refused as late, though there is time left: one of the clocks was set. Nothing was played, so
            // it can be asked once more by the right time.
            catch (BeaconException late) when (late.BeaconTime is { } now)
            {
                SetClock(now, asked);
                if (again || Environment.TickCount64 >= end) throw new TaskCanceledException(late.Message, late);
            }
        }
    }

    private static async Task<T> ReadAsync<T>(
        HttpResponseMessage response, JsonTypeInfo<T> type, CancellationToken cancel)
    {
        if (response.IsSuccessStatusCode)
        {
            return await response.Content.ReadFromJsonAsync(type, cancel).ConfigureAwait(false)
                ?? throw new BeaconException("INTERNAL", "Beacon sent an empty answer");
        }
        ErrorDetail? error = null;
        try
        {
            var body = await response.Content.ReadFromJsonAsync(BeaconJson.Default.ErrorBody, cancel)
                .ConfigureAwait(false);
            error = body?.Error;
        }
        catch (JsonException)
        {
            // Not Beacon's own error, such as a page from a proxy.
        }
        throw new BeaconException(
            error?.Code ?? "INTERNAL", error?.Message ?? $"Beacon answered {(int)response.StatusCode}")
        {
            BeaconTime = error?.Details is { ExpiresAt: not null } details ? details.Now : null,
        };
    }

    private static string Esc(string value) => Uri.EscapeDataString(value);
}

internal sealed record Me(BeaconActor Actor);
internal sealed record Announcement(BeaconMacro[] Macros);
internal sealed record AnnounceResult(string Id);
internal sealed record PingInput;
internal sealed record Ping(DateTimeOffset ServerTime);
internal sealed record ErrorDetail(string Code, string Message, LateDetails? Details = null);
internal sealed record LateDetails(long? ExpiresAt = null, long? Now = null);
internal sealed record ErrorBody(ErrorDetail? Error);

// Generated serializers, so the client also works in a trimmed or ahead-of-time compiled app.
[JsonSourceGenerationOptions(JsonSerializerDefaults.Web, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(BeaconCuelist[]))]
[JsonSerializable(typeof(BeaconCuelistState))]
[JsonSerializable(typeof(BeaconCueEvent))]
[JsonSerializable(typeof(BeaconMacroRun))]
[JsonSerializable(typeof(BeaconMacroUse[]))]
[JsonSerializable(typeof(BeaconCuelistsChange))]
[JsonSerializable(typeof(PingInput))]
[JsonSerializable(typeof(Ping))]
[JsonSerializable(typeof(Announcement))]
[JsonSerializable(typeof(AnnounceResult))]
[JsonSerializable(typeof(Me))]
[JsonSerializable(typeof(ErrorBody))]
internal sealed partial class BeaconJson : JsonSerializerContext;
