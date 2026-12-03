package dispatch108;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * "108 Emergency Dispatch" - the state ambulance fleet system.
 *
 * This is a plain Java class. There is no REST controller, no DTO layer and no OpenAPI spec:
 * Graftcode Gateway hosts the public static methods and every other runtime calls them as if
 * they were local (typed Grafts for Python/.NET/Java/Node, MCP tools for AI agents).
 */
public class AmbulanceDispatch {

    private static final Object LOCK = new Object();
    private static final Map<String, Ambulance> FLEET = new LinkedHashMap<>();
    private static final List<String> LOG = new ArrayList<>();
    private static int ticketSeq = 0;

    static {
        seed();
    }

    private static void seed() {
        FLEET.clear();
        LOG.clear();
        ticketSeq = 0;
        add("UP16-108-01", "ALS", "Sector 15 Fire Station", 28.5856, 77.3110, "Ravi K. / Meena S.");
        add("UP16-108-02", "BLS", "Sector 18 Police Post", 28.5705, 77.3245, "Arjun P. / Sana I.");
        add("UP16-108-03", "ALS", "Botanical Garden Hub", 28.5640, 77.3352, "Deepak R. / Anita V.");
        add("UP16-108-04", "BLS", "Sector 27 PHC", 28.5760, 77.3380, "Imran K. / Pooja D.");
        add("UP16-108-05", "ALS", "City Centre Hub", 28.5745, 77.3562, "Vikas T. / Rekha M.");
        add("UP16-108-06", "BLS", "Sector 51 Station", 28.5868, 77.3700, "Sunil B. / Kavya R.");
        add("UP16-108-07", "ALS", "Sector 62 Hub", 28.6190, 77.3655, "Harish N. / Farah Q.");
        add("UP16-108-08", "BLS", "Sector 63 Industrial", 28.6280, 77.3830, "Manoj Y. / Divya S.");
        add("UP16-108-09", "ALS", "Sector 76 Station", 28.5660, 77.3830, "Karan J. / Nisha L.");
        add("UP16-108-10", "BLS", "Mahamaya Flyover Post", 28.5480, 77.3390, "Rohit G. / Asha P.");
        add("UP16-108-11", "ALS", "Sector 93 Station", 28.5300, 77.3800, "Faisal A. / Priya C.");
        add("UP16-108-12", "BLS", "Expressway Toll Post", 28.5080, 77.3990, "Naveen S. / Geeta R.");
        add("UP16-108-13", "ALS", "Sector 137 Hub", 28.5105, 77.4080, "Ajay M. / Ritu K.");
        add("UP16-108-14", "BLS", "Sector 121 Station", 28.5950, 77.3990, "Sameer H. / Leela N.");
        log("SYSTEM", "Fleet loaded: " + FLEET.size() + " units on shift");
    }

    private static void add(String id, String level, String station, double lat, double lon, String crew) {
        FLEET.put(id, new Ambulance(id, level, station, lat, lon, crew));
    }

    private static void log(String unitId, String message) {
        LOG.add(Instant.now().toString() + "|" + unitId + "|" + message);
        if (LOG.size() > 200) {
            LOG.remove(0);
        }
    }

    /** Great-circle distance in kilometres. */
    public static double distanceKm(double lat1, double lon1, double lat2, double lon2) {
        double dLat = Math.toRadians(lat2 - lat1);
        double dLon = Math.toRadians(lon2 - lon1);
        double a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
                + Math.cos(Math.toRadians(lat1)) * Math.cos(Math.toRadians(lat2))
                * Math.sin(dLon / 2) * Math.sin(dLon / 2);
        return 6371.0 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    /**
     * Available units closest to a point (straight-line), best first.
     * requiredLevel: "ALS", "BLS" or "ANY". An ALS unit can always serve a BLS call.
     */
    public static Ambulance[] findCandidates(double lat, double lon, String requiredLevel, int maxResults) {
        synchronized (LOCK) {
            String need = requiredLevel == null ? "ANY" : requiredLevel.toUpperCase();
            List<Ambulance> out = new ArrayList<>();
            for (Ambulance a : FLEET.values()) {
                if (!"AVAILABLE".equals(a.getStatus())) {
                    continue;
                }
                if ("ALS".equals(need) && !"ALS".equals(a.getLevel())) {
                    continue;
                }
                out.add(a.copy());
            }
            out.sort(Comparator.comparingDouble(a -> distanceKm(lat, lon, a.getLat(), a.getLon())));
            int n = Math.max(0, Math.min(maxResults, out.size()));
            return out.subList(0, n).toArray(new Ambulance[0]);
        }
    }

    /** Assigns a unit to an incident. Returns the dispatch ticket number. */
    public static String assignUnit(String unitId, String incidentId, String destination) {
        synchronized (LOCK) {
            Ambulance a = FLEET.get(unitId);
            if (a == null) {
                throw new IllegalArgumentException("Unknown unit " + unitId);
            }
            if (!"AVAILABLE".equals(a.getStatus())) {
                throw new IllegalStateException(unitId + " is busy (" + a.getStatus() + ")");
            }
            a.setStatus("EN_ROUTE");
            a.setIncidentId(incidentId);
            ticketSeq++;
            String ticket = String.format("D108-%04d", ticketSeq);
            log(unitId, ticket + " assigned to " + incidentId + " -> " + destination);
            return ticket;
        }
    }

    /** GPS + status update from the unit's on-board terminal. */
    public static boolean updateUnit(String unitId, double lat, double lon, String status) {
        synchronized (LOCK) {
            Ambulance a = FLEET.get(unitId);
            if (a == null) {
                return false;
            }
            a.setLat(lat);
            a.setLon(lon);
            if (status != null && !status.isEmpty() && !status.equals(a.getStatus())) {
                log(unitId, a.getStatus() + " -> " + status);
                a.setStatus(status);
            }
            return true;
        }
    }

    /** Unit handed over its patient and is free for the next call. */
    public static boolean releaseUnit(String unitId) {
        synchronized (LOCK) {
            Ambulance a = FLEET.get(unitId);
            if (a == null) {
                return false;
            }
            a.setStatus("AVAILABLE");
            a.setIncidentId("");
            log(unitId, "released, back in service");
            return true;
        }
    }

    public static Ambulance getUnit(String unitId) {
        synchronized (LOCK) {
            Ambulance a = FLEET.get(unitId);
            return a == null ? null : a.copy();
        }
    }

    public static int countAvailable(String level) {
        synchronized (LOCK) {
            int n = 0;
            for (Ambulance a : FLEET.values()) {
                if ("AVAILABLE".equals(a.getStatus())
                        && (level == null || "ANY".equalsIgnoreCase(level) || level.equalsIgnoreCase(a.getLevel()))) {
                    n++;
                }
            }
            return n;
        }
    }

    /** Whole fleet as one JSON document (one round trip for dashboards). */
    public static String fleetJson() {
        synchronized (LOCK) {
            StringBuilder sb = new StringBuilder("[");
            boolean first = true;
            for (Ambulance a : FLEET.values()) {
                if (!first) {
                    sb.append(',');
                }
                first = false;
                sb.append('{')
                        .append("\"unitId\":").append(q(a.getUnitId())).append(',')
                        .append("\"level\":").append(q(a.getLevel())).append(',')
                        .append("\"station\":").append(q(a.getStation())).append(',')
                        .append("\"lat\":").append(a.getLat()).append(',')
                        .append("\"lon\":").append(a.getLon()).append(',')
                        .append("\"status\":").append(q(a.getStatus())).append(',')
                        .append("\"incidentId\":").append(q(a.getIncidentId())).append(',')
                        .append("\"crew\":").append(q(a.getCrew()))
                        .append('}');
            }
            return sb.append(']').toString();
        }
    }

    /** Last N dispatch log lines, newest last. Format: isoTime|unit|message */
    public static String[] recentLog(int lastN) {
        synchronized (LOCK) {
            int from = Math.max(0, LOG.size() - Math.max(0, lastN));
            return LOG.subList(from, LOG.size()).toArray(new String[0]);
        }
    }

    public static String runtimeInfo() {
        return "Java " + System.getProperty("java.version") + " (" + System.getProperty("java.vendor") + ")";
    }

    /** Restore the start-of-shift fleet. */
    public static boolean resetFleet() {
        synchronized (LOCK) {
            seed();
            return true;
        }
    }

    private static String q(String s) {
        if (s == null) {
            return "\"\"";
        }
        StringBuilder sb = new StringBuilder("\"");
        for (char c : s.toCharArray()) {
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                default: sb.append(c);
            }
        }
        return sb.append('"').toString();
    }
}
