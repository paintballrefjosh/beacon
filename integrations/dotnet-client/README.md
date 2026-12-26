# Beacon client for .NET

`BeaconClient.cs` lets a C# app play cues in Beacon and react when cues play. Copy the file into your
app. It needs .NET 9 or later and no packages.

```csharp
using Beacon;

var beacon = new BeaconClient(new Uri("http://192.168.1.20:8080"), token, BeaconDirection.Both);

// Beacon → your app
beacon.CueChanged += cue =>
{
    if (cue.Started) Dispatcher.UIThread.Post(() => RunMacroFor(cue.CueId));
};
beacon.ConnectionChanged += (up, reason) => Dispatcher.UIThread.Post(() => ShowStatus(up, reason));
beacon.Start();

// Your app → Beacon
await beacon.GoToAsync(slide.CuelistId, slide.CueId);
```

- **Token:** in Beacon, open **Admin → API Tokens → New token** and choose **Operator**. Make one for
  this app only: the client uses it to recognize the cues it played itself.
- **Send, receive or both:** `Direction` can be changed while the app runs. When sending is off, the play
  methods do nothing and return `null`. When receiving is off, `CueChanged` is not raised.
- **No loops:** `CueChanged` leaves out cues your app played. A follow after such a cue is reported,
  because Beacon started that one itself; `By` is then `null`.
- **Threads:** events arrive on a background thread. In Avalonia, use `Dispatcher.UIThread.Post`.
- **Lost connection:** the client reconnects by itself. Cues played in the meantime are not reported
  afterwards.
- **Failed requests** throw `BeaconException` when Beacon refuses, `HttpRequestException` when it
  cannot be reached and `TaskCanceledException` after 5 seconds. They are not repeated, so an old GO
  never arrives late.
- **Ids or numbers:** both work. Store the ids from `GetCuelistsAsync()`, so renumbering in Beacon does
  not break your slides.

`example/` is a small console app to try it with:

```sh
cd example
BEACON_TOKEN=... dotnet run -- http://127.0.0.1:8080
```
