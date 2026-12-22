import SwiftUI
import SeyaliCore

/// Creates a cloud Automation, laid out like the Windows app's "Create Automation" page: name, instructions, then
/// schedule and time, time zone and model side by side.
struct AutomationEditor: View {
    enum Kind: String, CaseIterable, Identifiable {
        case once = "Once"
        case daily = "Daily"
        case weekly = "Weekly"
        var id: String { rawValue }
    }

    let options: [ModelOption]
    let cloudAvailable: Bool
    let create: (NewCloudAutomation) async -> Bool
    let close: () -> Void

    @State private var name = ""
    @State private var instructions = ""
    @State private var kind: Kind = .daily
    @State private var time = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: Date()) ?? Date()
    @State private var date = Date().addingTimeInterval(3600)
    @State private var days: Set<Int> = [1, 2, 3, 4, 5]
    @State private var timeZone = TimeZone.current.identifier
    @State private var modelID: String?
    @State private var saving = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.xl) {
            header
            nameField
            instructionsField
            HStack(alignment: .top, spacing: Theme.Space.xl) {
                FormField(label: "Schedule") { schedulePicker }
                FormField(label: kind == .once ? "Run at" : "Time") { timePicker }
            }
            if kind == .weekly {
                FormField(label: "Days") { dayToggles }
            }
            HStack(alignment: .top, spacing: Theme.Space.xl) {
                FormField(label: "Time zone") { timeZonePicker }
                FormField(label: "Model") { modelPicker }
            }
            footer
        }
        .onAppear {
            if modelID == nil {
                modelID = (options.first(where: { $0.isDefault }) ?? options.first)?.id
            }
        }
    }

    private var header: some View {
        HStack(alignment: .top, spacing: Theme.Space.md) {
            IconButton(systemName: "arrow.left", help: "Back to Automations", action: close)
                .keyboardShortcut(.cancelAction)
            VStack(alignment: .leading, spacing: 4) {
                Text("Create Automation")
                    .font(Typography.title)
                    .tracking(-0.3)
                    .foregroundStyle(Theme.foreground)
                Text("Runs in your organization's cloud at the scheduled time.")
                    .font(Typography.body)
                    .foregroundStyle(Theme.mutedForeground)
            }
        }
    }

    private var nameField: some View {
        FormField(label: "Name") {
            TextField("Daily project summary", text: $name)
                .fieldChrome(height: 34)
        }
    }

    private var instructionsField: some View {
        VStack(alignment: .leading, spacing: 6) {
            FormField(label: "Instructions") {
                ZStack(alignment: .topLeading) {
                    TextEditor(text: $instructions)
                        .font(Typography.body)
                        .scrollContentBackground(.hidden)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 8)
                    if instructions.isEmpty {
                        Text("Describe the outcome, sources to check, and what a useful result should include.")
                            .font(Typography.body)
                            .foregroundStyle(Theme.faint)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .allowsHitTesting(false)
                    }
                }
                .frame(height: 140)
                .background(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).fill(Theme.surface))
                .overlay(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).strokeBorder(Theme.input, lineWidth: 1))
            }
            Text("Each run starts a new task in the cloud. It cannot answer approval questions, so anything your rules mark for approval is refused there.")
                .font(Typography.small)
                .foregroundStyle(Theme.mutedForeground)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var schedulePicker: some View {
        Picker("Schedule", selection: $kind) {
            ForEach(Kind.allCases) { kind in
                Text(kind.rawValue).tag(kind)
            }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private var timePicker: some View {
        if kind == .once {
            DatePicker("Run at", selection: $date, in: Date()..., displayedComponents: [.date, .hourAndMinute])
                .labelsHidden()
                .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute)
                .labelsHidden()
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var dayToggles: some View {
        HStack(spacing: 6) {
            ForEach(0..<7, id: \.self) { day in
                DayToggle(title: Calendar.current.veryShortWeekdaySymbols[day], isOn: days.contains(day)) {
                    if days.contains(day) { days.remove(day) } else { days.insert(day) }
                }
            }
        }
    }

    private var timeZonePicker: some View {
        Picker("Time zone", selection: $timeZone) {
            ForEach(TimeZone.knownTimeZoneIdentifiers, id: \.self) { identifier in
                Text(identifier).tag(identifier)
            }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var modelPicker: some View {
        Picker("Model", selection: $modelID) {
            ForEach(options) { option in
                Text(option.isDefault ? "\(option.shortName) (default)" : option.shortName).tag(Optional(option.id))
            }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var footer: some View {
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            if !cloudAvailable {
                HStack(spacing: 6) {
                    Image(systemName: "lock")
                    Text("Cloud Automations are off until the console's cloud worker checks in. Your administrator can turn it on.")
                        .fixedSize(horizontal: false, vertical: true)
                }
                .font(Typography.small)
                .foregroundStyle(Theme.mutedForeground)
            }
            if let problem = draft?.problems.first, !name.isEmpty || !instructions.isEmpty {
                Text(problem)
                    .font(Typography.small)
                    .foregroundStyle(Theme.mutedForeground)
            }
            HStack(spacing: Theme.Space.sm) {
                Spacer()
                Button("Cancel", action: close)
                    .buttonStyle(SeyaliButtonStyle(kind: .secondary, height: 34))
                Button(saving ? "Creating" : "Create and activate") { save() }
                    .buttonStyle(SeyaliButtonStyle(kind: .primary, height: 34))
                    .disabled(saving || draft == nil || !(draft?.problems.isEmpty ?? false))
            }
        }
    }

    private func save() {
        guard let draft = draft else { return }
        saving = true
        Task {
            let created = await create(draft)
            saving = false
            if created { close() }
        }
    }

    private var draft: NewCloudAutomation? {
        guard let option = options.first(where: { $0.id == modelID }) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone.current
        let clock = calendar.dateComponents([.hour, .minute], from: time)
        let hour = clock.hour ?? 9
        let minute = clock.minute ?? 0
        let schedule: AutomationSchedule
        switch kind {
        case .once:
            schedule = .once(timezone: timeZone, at: Int64(date.timeIntervalSince1970 * 1000))
        case .daily:
            schedule = .daily(timezone: timeZone, hour: hour, minute: minute)
        case .weekly:
            schedule = .weekly(timezone: timeZone, daysOfWeek: days.sorted(), hour: hour, minute: minute)
        }
        return NewCloudAutomation(name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                                  instructions: instructions.trimmingCharacters(in: .whitespacesAndNewlines),
                                  schedule: schedule, model: option.automationRef)
    }
}

/// A label above its control.
struct FormField<Content: View>: View {
    let label: String
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label)
                .font(Typography.bodyMedium)
                .foregroundStyle(Theme.foreground)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// One weekday in the weekly schedule.
struct DayToggle: View {
    let title: String
    let isOn: Bool
    let toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            Text(title)
                .font(Typography.bodyMedium)
                .foregroundStyle(isOn ? Theme.primaryForeground : Theme.foreground)
                .frame(width: 32, height: 32)
                .background(Circle().fill(isOn ? Theme.primary : Theme.surface))
                .overlay(Circle().strokeBorder(isOn ? Color.clear : Theme.border, lineWidth: 1))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
    }
}
