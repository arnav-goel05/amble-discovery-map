export const eventDiscoveryFixture = {
  pois: [],
  landmarks: [
    {
      id: "fixture-hall",
      label: "Fixture Hall",
      anchor: { lng: 103.8579, lat: 1.2858 },
      events: [
        {
          id: "fixture:1",
          title: "A Complete Event Title That Must Never Be Truncated",
          dateText: "14 Jul 2026",
          venue: "Fixture Hall",
          category: "Performances",
        },
        {
          id: "fixture:2",
          title: "Second Upcoming Event",
          dateText: "15 Jul 2026",
          venue: "Fixture Hall",
          category: "Exhibitions",
        },
      ],
    },
    {
      id: "trail-east",
      label: "Trail East",
      anchor: { lng: 103.859, lat: 1.2862 },
      events: [
        {
          id: "island-art-trail",
          title: "Island Art Trail",
          dateText: "20 Jul 2026",
          venue: "Trail East",
          category: "Tours & Experiences",
          venueOccurrences: [
            {
              venueOccurrenceId: "trail-east",
              publishedVenueName: "Trail East",
            },
            {
              venueOccurrenceId: "trail-west",
              publishedVenueName: "Trail West",
            },
          ],
        },
      ],
    },
    {
      id: "trail-west",
      label: "Trail West",
      anchor: { lng: 103.8568, lat: 1.2854 },
      events: [
        {
          id: "island-art-trail",
          title: "Island Art Trail",
          dateText: "20 Jul 2026",
          venue: "Trail West",
          category: "Tours & Experiences",
          venueOccurrences: [
            {
              venueOccurrenceId: "trail-east",
              publishedVenueName: "Trail East",
            },
            {
              venueOccurrenceId: "trail-west",
              publishedVenueName: "Trail West",
            },
          ],
        },
      ],
    },
  ],
  backgroundTilesetUrl: "poi-tiles/wisma-geylang-serai/tileset.json",
  poiTilesetUrl: "poi-tiles/event-venues/tileset.json",
  offMapEvents: [
    {
      id: "secret-supper",
      title: "Secret Supper",
      venue: "Location TBA",
      publicPlacement: "off_map",
      mappingStatus: "not_required",
      lifecycleState: "active",
      offMapSubtype: "secret_tba",
      schedule: { kind: "anytime", displayText: "Anytime" },
    },
    {
      id: "studio-trail",
      title: "Studio Trail",
      venue: "Various venues",
      publicPlacement: "off_map",
      mappingStatus: "not_required",
      lifecycleState: "active",
      offMapSubtype: "multiple_locations",
      freshness: "stale",
      schedule: { kind: "selectable", displayText: "Select a date" },
    },
    {
      id: "cycling-route",
      title: "Cycling Route",
      venue: "Marina Bay route",
      publicPlacement: "off_map",
      mappingStatus: "not_required",
      lifecycleState: "active",
      offMapSubtype: "mobile_route",
      schedule: {
        kind: "exact",
        start: "2026-07-19T08:00:00+08:00",
        displayText: "19 July 2026",
      },
    },
    {
      id: "park-picnic",
      title: "Park Picnic",
      venue: "East Coast Park",
      publicPlacement: "off_map",
      mappingStatus: "not_required",
      lifecycleState: "active",
      offMapSubtype: "broad_area",
      schedule: { kind: "anytime", displayText: "Anytime" },
    },
  ],
};
