using System.Net.NetworkInformation;
using Microsoft.UI.Dispatching;
using Microsoft.Windows.System.Power;
using SeyaliCore.ViewModels;

namespace SeyaliAgent.Services;

/// <summary>
/// Sleep, resume and network changes for remote access and cloud handoff, like the Mac app's workspace notifications:
/// before the PC sleeps the runner closes its event stream and a last checkpoint is saved; on resume, and when the
/// network comes back or changes, the runner reconnects at once and cloud sessions are brought back.
/// </summary>
public static class SystemWatcher
{
    public static void Watch(AppViewModel model, DispatcherQueue queue)
    {
        PowerManager.SystemSuspendStatusChanged += (_, _) => queue.TryEnqueue(() =>
        {
            switch (PowerManager.SystemSuspendStatus)
            {
                case SystemSuspendStatus.Entering:
                    model.Remote.Suspend();
                    _ = model.Handoff.SaveBeforeSleepAsync();
                    break;
                case SystemSuspendStatus.AutoResume or SystemSuspendStatus.ManualResume:
                    model.Remote.Reconnect();
                    break;
            }
        });
        NetworkChange.NetworkAvailabilityChanged += (_, e) =>
        {
            if (e.IsAvailable) queue.TryEnqueue(model.Remote.Reconnect);
        };
        NetworkChange.NetworkAddressChanged += (_, _) => queue.TryEnqueue(model.Remote.Reconnect);
    }
}
