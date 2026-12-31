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

// Macros you can put on a cue in Beacon (Edit cue, Macros)
beacon.MacroRequested += run => Dispatcher.UIThread.Post(() => RunMacro(run.Id));
await beacon.SetMacrosAsync(macros.Select(m => new BeaconMacro(m.Id, m.Name)));

beacon.ConnectionChanged += (up, reason) => Dispatcher.UIThread.Post(() => ShowStatus(up, reason));
beacon.Start();

// Your app → Beacon
await beacon.GoToAsync(slide.CuelistId, slide.CueId);
```

- **Token:** in Beacon, open **Admin → API Tokens → New token** and choose **Operator**. Make one for
  this app only: the client uses it to recognize the cues it played itself.
- **Send, receive or both:** `Direction` can be changed while the app runs. When sending is off, the play
  methods do nothing and return `null`. When receiving is off, `CueChanged` and
  `MacroRequested` are not raised. Beacon has the same choice under **Setup → Integrations → Apps**; a
  direction works only when both sides allow it.
- **Macros:** call `SetMacrosAsync` again when the list changes. Keep a macro's id the same when you rename
  it. A `Group`, `Description` or small `Image` helps people find it. `GetMacrosInUseAsync()` tells which
  macros cues have, in every show: keep those in the list, with `Available = false` if they cannot run now. Cues remember your app by the **name of its token**, so give a new token the same name.
- **No loops:** `CueChanged` leaves out cues your app played, and those cues do not run its macros. A follow after such a cue is reported,
  because Beacon started that one itself; `By` is then `null`.
- **Threads:** events arrive on a background thread. In Avalonia, use `Dispatcher.UIThread.Post`.
- **Lost connection:** the client reconnects by itself. Cues played in the meantime are not reported
  afterwards.
- **Changes in Beacon:** `CuelistsChanged` tells when to call `GetCuelistsAsync()` again, and
  `AllowedChanged` which direction Beacon's own setting allows. Both come whatever `Direction` is.
- **Failed requests** throw `BeaconException` when Beacon refuses, `HttpRequestException` when it
  cannot be reached and `TaskCanceledException` after 5 seconds. They are not repeated, and Beacon refuses
  a play request that reaches it later than that, so an old GO never plays. Give a shorter time with
  `within`: `GoAsync(list, TimeSpan.FromSeconds(2))`.
- **Beacon 0.35 and older** work too, without the notices, the macro details and the refusal of late requests;
  `GetMacrosInUseAsync()` then returns `null`.
- **Ids or numbers:** both work. Store the ids from `GetCuelistsAsync()`, so renumbering in Beacon does
  not break your slides.

`example/` is a small console app to try it with:

```sh
cd example
BEACON_TOKEN=... dotnet run -- http://127.0.0.1:8080
```
