using System.Text.Json;
using GoldenHourEngine = graft.pypi.goldenhour;
using GoldenHourGraft = graft.pypi.goldenhour_command;

namespace HospitalNetwork;

/// <summary>
/// District Hospital Network: live ICU and emergency beds, blood banks, incoming-patient alerts and transfers.
/// A plain C# class. Graftcode Gateway hosts it; callers in any language use a typed Graft,
/// and AI agents get its public static methods as MCP tools. No controllers, no DTO mapping.
/// It also calls out: a transfer request goes to the GoldenHour command engine (Python) through the
/// engine's generated NuGet Graft, like calling a local library.
/// </summary>
public class HospitalRegistry
{
    private static readonly object Gate = new();
    private static readonly Dictionary<string, HospitalState> Hospitals = new();
    private static readonly Dictionary<string, ReservationState> Reservations = new();
    private static readonly List<TransferState> Transfers = new();
    private static int _seq;

    static HospitalRegistry()
    {
        GoldenHourGraft.GraftConfig.Host = Environment.GetEnvironmentVariable("COMMAND_HOST") ?? "ws://localhost:7301/ws";
        Seed();
    }

    private static void Seed()
    {
        Hospitals.Clear();
        Reservations.Clear();
        Transfers.Clear();
        _seq = 0;
        AddHospital("HSP-YTC", "Yamuna Trauma Centre", "Sector 62", 28.6205, 77.3625, 1, 4, 14,
            new[] { "trauma", "neuro", "general" }, new[] { 6, 2, 8, 1, 10, 3, 3, 1 });
        AddHospital("HSP-HMS", "Hindon Multispeciality", "Sector 128", 28.5235, 77.3720, 1, 3, 10,
            new[] { "trauma", "cardiac", "general" }, new[] { 4, 1, 6, 1, 7, 2, 2, 0 });
        AddHospital("HSP-NCH", "Noida City Hospital", "Sector 30", 28.5790, 77.3440, 2, 5, 22,
            new[] { "general", "pediatric", "obstetric", "trauma" }, new[] { 5, 1, 5, 1, 9, 1, 2, 1 });
        AddHospital("HSP-HRT", "Sector 18 Heart Institute", "Sector 19", 28.5770, 77.3220, 2, 2, 8,
            new[] { "cardiac", "general" }, new[] { 3, 1, 4, 0, 6, 1, 1, 0 });
        AddHospital("HSP-BRN", "Okhla Burns & Plastic Surgery Unit", "Sector 71", 28.5875, 77.3800, 2, 2, 6,
            new[] { "burns", "trauma" }, new[] { 3, 1, 3, 1, 5, 2, 1, 0 });
        AddHospital("HSP-ENS", "Expressway Neuro & Spine", "Sector 137", 28.5125, 77.4010, 1, 2, 9,
            new[] { "neuro", "trauma", "general" }, new[] { 4, 1, 4, 1, 6, 1, 2, 1 });
        AddHospital("HSP-CHD", "Sector 50 Children's Hospital", "Sector 50", 28.5700, 77.3640, 3, 2, 12,
            new[] { "pediatric", "general" }, new[] { 2, 0, 3, 0, 4, 1, 1, 0 });
    }

    private static readonly string[] BloodGroups = { "A+", "A-", "B+", "B-", "O+", "O-", "AB+", "AB-" };

    private static void AddHospital(string id, string name, string area, double lat, double lon, int traumaLevel,
        int icu, int general, string[] specialties, int[] blood)
    {
        var h = new HospitalState
        {
            Id = id, Name = name, Area = area, Lat = lat, Lon = lon, TraumaLevel = traumaLevel,
            IcuFree = icu, IcuTotal = icu + 2, GeneralFree = general, Specialties = specialties.ToList(),
        };
        for (var i = 0; i < BloodGroups.Length; i++) h.Blood[BloodGroups[i]] = blood[i];
        Hospitals[id] = h;
    }

    private static string Norm(string? s) => (s ?? "").Trim().ToLowerInvariant();

    private static int BloodFor(HospitalState h, string? group)
    {
        var g = (group ?? "").Trim().ToUpperInvariant();
        if (g.Length == 0 || g == "UNKNOWN") return h.Blood["O-"] + h.Blood["O+"];
        return h.Blood.TryGetValue(g, out var n) ? n : 0;
    }

    /// <summary>Hospitals offering a specialty with at least minIcuBeds free ICU beds.</summary>
    public static BedOffer[] FindBeds(string specialty, string bloodGroup, int minIcuBeds)
    {
        lock (Gate)
        {
            var spec = Norm(specialty);
            return Hospitals.Values
                .Where(h => spec.Length == 0 || spec == "any" || h.Specialties.Contains(spec))
                .Where(h => minIcuBeds <= 0 ? h.IcuFree + h.GeneralFree > 0 : h.IcuFree >= minIcuBeds)
                .OrderBy(h => h.TraumaLevel).ThenByDescending(h => h.IcuFree)
                .Select(h => new BedOffer
                {
                    HospitalId = h.Id, HospitalName = h.Name, Lat = h.Lat, Lon = h.Lon,
                    Specialty = spec.Length == 0 ? "general" : spec, IcuFree = h.IcuFree,
                    GeneralFree = h.GeneralFree, BloodUnits = BloodFor(h, bloodGroup), TraumaLevel = h.TraumaLevel,
                })
                .ToArray();
        }
    }

    /// <summary>
    /// Holds a bed for an incoming patient: an ICU bed if needsIcu (else an emergency-department bed, or the
    /// last ICU bed when the ED is full). Returns the reservation id, ICU-0001 or ED-0002.
    /// </summary>
    public static string ReserveBed(string hospitalId, string incidentId, string specialty, string patientSummary,
        bool needsIcu)
    {
        lock (Gate)
        {
            if (!Hospitals.TryGetValue(hospitalId, out var h))
                throw new ArgumentException($"Unknown hospital {hospitalId}");
            string kind;
            if (needsIcu && h.IcuFree > 0) { h.IcuFree--; kind = "ICU"; }
            else if (needsIcu) throw new InvalidOperationException($"{h.Name} has no free ICU bed");
            else if (h.GeneralFree > 0) { h.GeneralFree--; kind = "ED"; }
            else if (h.IcuFree > 0) { h.IcuFree--; kind = "ICU"; }
            else throw new InvalidOperationException($"{h.Name} has no free bed");
            _seq++;
            var id = $"{kind}-{_seq:0000}";
            Reservations[id] = new ReservationState
            {
                Id = id, HospitalId = hospitalId, IncidentId = incidentId, Specialty = Norm(specialty),
                Summary = patientSummary, Status = "HELD", CreatedUtc = DateTime.UtcNow, Kind = kind,
            };
            return id;
        }
    }

    /// <summary>Warns the emergency department that a patient is on the way; sets aside blood units.</summary>
    public static string PreAlert(string reservationId, int etaMinutes, string bloodGroup, int bloodUnits)
    {
        lock (Gate)
        {
            if (!Reservations.TryGetValue(reservationId, out var r))
                throw new ArgumentException($"Unknown reservation {reservationId}");
            var h = Hospitals[r.HospitalId];
            var g = (bloodGroup ?? "").Trim().ToUpperInvariant();
            var held = 0;
            if (bloodUnits > 0)
            {
                var key = h.Blood.ContainsKey(g) ? g : "O-";
                held = Math.Min(bloodUnits, h.Blood[key]);
                h.Blood[key] -= held;
                r.BloodHeld = $"{held} x {key}";
            }
            r.EtaMinutes = etaMinutes;
            r.Status = "INBOUND";
            return $"{h.Name} ED alerted: {r.Summary}; ETA {etaMinutes} min; {(r.Kind == "ICU" ? "ICU" : "emergency")} bed held" +
                   (held > 0 ? $"; {r.BloodHeld} blood cross-matched" : "");
        }
    }

    /// <summary>Patient arrived and was handed over to the hospital team.</summary>
    public static bool AdmitPatient(string reservationId)
    {
        lock (Gate)
        {
            if (!Reservations.TryGetValue(reservationId, out var r)) return false;
            r.Status = "ADMITTED";
            r.EtaMinutes = 0;
            return true;
        }
    }

    /// <summary>Releases a held bed (e.g. patient diverted).</summary>
    public static bool CancelReservation(string reservationId)
    {
        lock (Gate)
        {
            if (!Reservations.TryGetValue(reservationId, out var r) || r.Status == "ADMITTED") return false;
            if (r.Kind == "ICU") Hospitals[r.HospitalId].IcuFree++;
            else Hospitals[r.HospitalId].GeneralFree++;
            r.Status = "CANCELLED";
            return true;
        }
    }

    /// <summary>Hospital staff update their free ICU bed count (from the bed-board screen).</summary>
    public static int UpdateIcuBeds(string hospitalId, int delta)
    {
        lock (Gate)
        {
            if (!Hospitals.TryGetValue(hospitalId, out var h)) throw new ArgumentException($"Unknown hospital {hospitalId}");
            h.IcuFree = Math.Clamp(h.IcuFree + delta, 0, h.IcuTotal);
            return h.IcuFree;
        }
    }

    public static int TotalIcuFree()
    {
        lock (Gate) return Hospitals.Values.Sum(h => h.IcuFree);
    }

    /// <summary>
    /// A doctor at hospitalId needs a patient moved to a hospital that can treat them (e.g. a child with a head
    /// injury needs neurosurgery). The hospital system books the ALS ambulance itself, by calling the GoldenHour
    /// command engine (Python) through its NuGet Graft; the engine gets the unit from 108 Dispatch (Java) and
    /// the receiving bed from this registry. specialty: neuro, burns, cardiac, trauma, pediatric, obstetric.
    /// Returns the engine's answer as JSON with its call id.
    /// </summary>
    public static string RequestTransfer(string hospitalId, string specialty, int severity, string reason)
    {
        HospitalState? h;
        lock (Gate)
        {
            if (!Hospitals.TryGetValue(hospitalId, out h))
                throw new ArgumentException($"Unknown hospital {hospitalId}");
        }
        // Outside the lock: the engine plans in the background and calls back into FindBeds and ReserveBed.
        var answer = GoldenHourEngine.HospitalLink.RequestTransfer(h.Id, h.Name, h.Lat, h.Lon, Norm(specialty),
            Math.Clamp(severity, 1, 5), reason ?? "");
        var callId = JsonDocument.Parse(answer).RootElement.GetProperty("call").GetString() ?? "";
        lock (Gate)
        {
            Transfers.Add(new TransferState
            {
                HospitalId = h.Id, CallId = callId, Specialty = Norm(specialty), Reason = reason ?? "",
                CreatedUtc = DateTime.UtcNow,
            });
        }
        return answer;
    }

    /// <summary>The whole bed board (hospitals, beds, blood, inbound patients) as JSON, in one round trip.</summary>
    public static string BoardJson()
    {
        lock (Gate)
        {
            var board = Hospitals.Values.Select(h => new
            {
                id = h.Id, name = h.Name, area = h.Area, lat = h.Lat, lon = h.Lon, traumaLevel = h.TraumaLevel,
                icuFree = h.IcuFree, icuTotal = h.IcuTotal, generalFree = h.GeneralFree,
                specialties = h.Specialties, blood = h.Blood,
                inbound = Reservations.Values.Where(r => r.HospitalId == h.Id && r.Status != "CANCELLED")
                    .OrderByDescending(r => r.CreatedUtc).Take(6)
                    .Select(r => new
                    {
                        id = r.Id, incidentId = r.IncidentId, status = r.Status, eta = r.EtaMinutes,
                        summary = r.Summary, blood = r.BloodHeld, kind = r.Kind,
                    }),
                transfers = Transfers.Where(t => t.HospitalId == h.Id).OrderByDescending(t => t.CreatedUtc).Take(3)
                    .Select(t => new { callId = t.CallId, specialty = t.Specialty, reason = t.Reason }),
            });
            return JsonSerializer.Serialize(board);
        }
    }

    public static string RuntimeInfo() =>
        $".NET {Environment.Version} on {System.Runtime.InteropServices.RuntimeInformation.OSDescription}";

    /// <summary>Restore start-of-shift bed and blood numbers.</summary>
    public static bool ResetNetwork()
    {
        lock (Gate)
        {
            Seed();
            return true;
        }
    }

    private sealed class HospitalState
    {
        public string Id = "", Name = "", Area = "";
        public double Lat, Lon;
        public int TraumaLevel, IcuFree, IcuTotal, GeneralFree;
        public List<string> Specialties = new();
        public Dictionary<string, int> Blood = new();
    }

    private sealed class ReservationState
    {
        public string Id = "", HospitalId = "", IncidentId = "", Specialty = "", Summary = "", Status = "";
        public string BloodHeld = "", Kind = "ICU";
        public int EtaMinutes;
        public DateTime CreatedUtc;
    }

    private sealed class TransferState
    {
        public string HospitalId = "", CallId = "", Specialty = "", Reason = "";
        public DateTime CreatedUtc;
    }
}
