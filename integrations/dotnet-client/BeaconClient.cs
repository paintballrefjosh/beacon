// A small client for the Beacon lighting API. Copy this file into your app; it needs .NET 9 or
// later and no packages. See README.md next to it.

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

/// <summary>Something your app can do for a cue. Keep the id when you rename it.</summary>
public sealed record BeaconMacro(string Id, string Name);

/// <summary>A cue asks your app to run one of its macros.</summary>
public sealed record BeaconMacroRun(
    string Id, string Name, string CuelistId, string CueId, string CueNumber, string CueName, double At);

/// <summary>Beacon refused a request. <c>Code</c> is for example NOT_FOUND or SHOW_LOCKED.</summary>
public sealed class BeaconException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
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

    private readonly HttpClient _http;
    private readonly Uri _socketUri;
    private readonly string _token;
    private readonly CancellationTokenSource _stop = new();
    private Task? _listening;
    private volatile BeaconMacro[]? _macros;

    /// <param name="server">Beacon's address, such as http://192.168.1.20:8080</param>
    /// <param name="token">An API token made for this app only (Admin, API Tokens).</param>
    public BeaconClient(Uri server, string token, BeaconDirection direction = BeaconDirection.Both)
    {
        _token = token;
        Direction = direction;
        var api = new Uri(server, "/api/v1/");
        _http = new HttpClient { BaseAddress = api, Timeout = TimeSpan.FromSeconds(5) };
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
    /// The connection came up (true), or was lost or could not be made (false, with the reason).
    /// Beacon does not repeat what happened in between.
    /// </summary>
    public event Action<bool, string?>? ConnectionChanged;

    /// <summary>
    /// One of your own handlers of <see cref="CueChanged"/> or <see cref="MacroRequested"/> failed.
    /// </summary>
    public event Action<Exception>? HandlerFailed;

    // ---- playing ---------------------------------------------------------------------------------
    // Each returns null, and does nothing, while Direction does not include Send. A failed request is
    // not repeated: a GO that arrives late is worse than one that does not arrive.

    /// <summary>Play the next cue.</summary>
    public Task<BeaconCuelistState?> GoAsync(string cuelist, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/go", cancel);

    /// <summary>Play one cue.</summary>
    public Task<BeaconCuelistState?> GoToAsync(string cuelist, string cue, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/cues/{Esc(cue)}/go", cancel);

    /// <summary>Go back to the previous cue.</summary>
    public Task<BeaconCuelistState?> BackAsync(string cuelist, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/back", cancel);

    /// <summary>Hold a running fade. Does nothing when nothing is moving.</summary>
    public Task<BeaconCuelistState?> PauseAsync(string cuelist, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/pause", cancel);

    public Task<BeaconCuelistState?> ResumeAsync(string cuelist, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/resume", cancel);

    /// <summary>Fade the cuelist out.</summary>
    public Task<BeaconCuelistState?> ReleaseAsync(string cuelist, CancellationToken cancel = default) =>
        PlayAsync($"cuelists/{Esc(cuelist)}/release", cancel);

    // ---- reading ---------------------------------------------------------------------------------

    /// <summary>The cuelists of the open show with their cues, to choose from in your app.</summary>
    public async Task<IReadOnlyList<BeaconCuelist>> GetCuelistsAsync(CancellationToken cancel = default)
    {
        using var response = await _http.GetAsync("cuelists?include=cues", cancel).ConfigureAwait(false);
        return await ReadAsync(response, BeaconJson.Default.BeaconCuelistArray, cancel).ConfigureAwait(false);
    }

    // ---- macros ------------------------------------------------------------------------------------

    /// <summary>
    /// Offer your macros, to choose from in Beacon's Edit cue dialog. Call it before
    /// <see cref="Start"/> and again when they change; the client repeats it after reconnecting.
    /// </summary>
    public async Task SetMacrosAsync(IEnumerable<BeaconMacro> macros, CancellationToken cancel = default)
    {
        _macros = [.. macros];
        if (Connected) await AnnounceAsync(cancel).ConfigureAwait(false);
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

        socket.Options.SetRequestHeader("Authorization", $"Bearer {_token}");
        // Notice a cable that was pulled, or a computer that went to sleep.
        socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(5);
        socket.Options.KeepAliveTimeout = TimeSpan.FromSeconds(10);
        await socket.ConnectAsync(_socketUri, limit.Token).ConfigureAwait(false);
        await socket.SendAsync(
            """{"type":"subscribe","id":"cues","topics":["cue.events","macros"]}"""u8.ToArray(),
            WebSocketMessageType.Text, true, limit.Token).ConfigureAwait(false);
        return me.Actor.Id;
    }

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
            var error = message.GetProperty("error").Deserialize(BeaconJson.Default.ErrorDetail);
            throw new BeaconException(error?.Code ?? "INTERNAL", error?.Message ?? "Beacon refused the connection");
        }
        if (type != "event" || !Direction.HasFlag(BeaconDirection.Receive)) return;
        var topic = message.GetProperty("topic").GetString();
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

    private async Task<BeaconCuelistState?> PlayAsync(string path, CancellationToken cancel)
    {
        if (!Direction.HasFlag(BeaconDirection.Send)) return null;
        using var response = await _http.PostAsync(path, null, cancel).ConfigureAwait(false);
        return await ReadAsync(response, BeaconJson.Default.BeaconCuelistState, cancel).ConfigureAwait(false);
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
            error?.Code ?? "INTERNAL", error?.Message ?? $"Beacon answered {(int)response.StatusCode}");
    }

    private static string Esc(string value) => Uri.EscapeDataString(value);
}

internal sealed record Me(BeaconActor Actor);
internal sealed record Announcement(BeaconMacro[] Macros);
internal sealed record AnnounceResult(string Id);
internal sealed record ErrorDetail(string Code, string Message);
internal sealed record ErrorBody(ErrorDetail? Error);

// Generated serializers, so the client also works in a trimmed or ahead-of-time compiled app.
[JsonSourceGenerationOptions(JsonSerializerDefaults.Web)]
[JsonSerializable(typeof(BeaconCuelist[]))]
[JsonSerializable(typeof(BeaconCuelistState))]
[JsonSerializable(typeof(BeaconCueEvent))]
[JsonSerializable(typeof(BeaconMacroRun))]
[JsonSerializable(typeof(Announcement))]
[JsonSerializable(typeof(AnnounceResult))]
[JsonSerializable(typeof(Me))]
[JsonSerializable(typeof(ErrorBody))]
internal sealed partial class BeaconJson : JsonSerializerContext;
