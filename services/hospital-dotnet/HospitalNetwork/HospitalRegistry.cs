using System.Text.Json;

namespace HospitalNetwork;

/// <summary>
/// District Hospital Network: live ICU beds, blood banks and incoming-patient alerts.
/// A plain C# class. Graftcode Gateway hosts it; callers in any language use a typed Graft,
/// and AI agents get its public static methods as MCP tools. No controllers, no DTO mapping.
/// </summary>
public class HospitalRegistry
{
    private static readonly object Gate = new();
    private static readonly Dictionary<string, HospitalState> Hospitals = new();
    private static readonly Dictionary<string, ReservationState> Reservations = new();
    private static int _seq;

    static HospitalRegistry() => Seed();

    private static void Seed()
    {
        Hospitals.Clear();
        Reservations.Clear();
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

    /// <summary>Holds an ICU bed for an incoming patient. Returns the reservation id.</summary>
    public static string ReserveBed(string hospitalId, string incidentId, string specialty, string patientSummary)
    {
        lock (Gate)
        {
            if (!Hospitals.TryGetValue(hospitalId, out var h))
                throw new ArgumentException($"Unknown hospital {hospitalId}");
            if (h.IcuFree <= 0)
                throw new InvalidOperationException($"{h.Name} has no free ICU bed");
            h.IcuFree--;
            _seq++;
            var id = $"RSV-{_seq:0000}";
            Reservations[id] = new ReservationState
            {
                Id = id, HospitalId = hospitalId, IncidentId = incidentId, Specialty = Norm(specialty),
                Summary = patientSummary, Status = "HELD", CreatedUtc = DateTime.UtcNow,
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
            return $"{h.Name} ED alerted: {r.Summary}; ETA {etaMinutes} min; ICU bed held" +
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
            Hospitals[r.HospitalId].IcuFree++;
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
                        summary = r.Summary, blood = r.BloodHeld,
                    }),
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
        public string BloodHeld = "";
        public int EtaMinutes;
        public DateTime CreatedUtc;
    }
}
