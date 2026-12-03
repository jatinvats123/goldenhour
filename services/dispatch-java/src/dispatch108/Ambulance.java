package dispatch108;

/**
 * One ambulance in the 108 fleet, as the legacy dispatch system knows it.
 */
public class Ambulance {
    private String unitId;
    private String level;      // ALS (advanced life support) or BLS (basic)
    private String station;
    private double lat;
    private double lon;
    private String status;     // AVAILABLE, EN_ROUTE, ON_SCENE, TRANSPORTING, AT_HOSPITAL
    private String incidentId; // "" when idle
    private String crew;

    public Ambulance() {
    }

    Ambulance(String unitId, String level, String station, double lat, double lon, String crew) {
        this.unitId = unitId;
        this.level = level;
        this.station = station;
        this.lat = lat;
        this.lon = lon;
        this.crew = crew;
        this.status = "AVAILABLE";
        this.incidentId = "";
    }

    Ambulance copy() {
        Ambulance a = new Ambulance(unitId, level, station, lat, lon, crew);
        a.status = status;
        a.incidentId = incidentId;
        return a;
    }

    public String getUnitId() { return unitId; }
    public void setUnitId(String unitId) { this.unitId = unitId; }
    public String getLevel() { return level; }
    public void setLevel(String level) { this.level = level; }
    public String getStation() { return station; }
    public void setStation(String station) { this.station = station; }
    public double getLat() { return lat; }
    public void setLat(double lat) { this.lat = lat; }
    public double getLon() { return lon; }
    public void setLon(double lon) { this.lon = lon; }
    public String getStatus() { return status; }
    public void setStatus(String status) { this.status = status; }
    public String getIncidentId() { return incidentId; }
    public void setIncidentId(String incidentId) { this.incidentId = incidentId; }
    public String getCrew() { return crew; }
    public void setCrew(String crew) { this.crew = crew; }
}
