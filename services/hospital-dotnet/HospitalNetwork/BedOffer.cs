namespace HospitalNetwork;

/// <summary>A hospital that can take a patient right now.</summary>
public class BedOffer
{
    public string HospitalId { get; set; } = "";
    public string HospitalName { get; set; } = "";
    public double Lat { get; set; }
    public double Lon { get; set; }
    public string Specialty { get; set; } = "";
    public int IcuFree { get; set; }
    public int GeneralFree { get; set; }
    public int BloodUnits { get; set; }
    public int TraumaLevel { get; set; }
}
