# Changelog

## WINTERCORE — Industrial Core Beta 1 (`2.0.2-beta.1`)

### Browser workspace

- The **Industrial Command Center** brings together projects, assignments, inventory, department workload, and issues requiring attention. Financial reports require manager access.
- The shared EVE item catalog resolves names and type IDs from a versioned SDE. The **Corporate Blueprint Registry**, available in Blueprint Library, tracks custody, originals, copies, ME, TE, and usable runs.
- **Production Planner** expands manufacturing and reaction dependencies recursively. Advanced planning estimates whole runs, requirements, costs, profit, and timing using manual facility profiles and reported producer capacity.
- **Corporate Projects** retain plan revisions, approvals, budgets, dependencies, and recorded costs. Transactional stock and blueprint allocations coordinate competing reservations and settle through the work order or task workflow.
- The project coordination workflow generates work order proposals for manager review and conversion. Departments group assignments, priorities, deadlines, and blockers.
- Membership and role checks protect corporation actions. Single-use desktop pairing, bounded ESI requests, and database guards improve session, dispatch, reservation, and settlement reliability.

### Windows desktop

- WINTERCORE keeps the mining audit, appraisal, market comparison, materials shortfall, production and hauling calculators, and paired corporation order board. The Corporation page opens the browser workflows using the configured workspace URL.
- The MSI bundles Java 21. Its numeric product version is `2.0.2`. The desktop uses the established settings and audit database locations.

### Operating limitations

- Record physical output custody manually in Corporate Stock before reserving it downstream. Enter and maintain facility profiles manually.
- Market estimates use regional top-of-book quotes and may differ from execution prices. Review unsupported sourcing and partially completed production manually when flagged.
- The workspace tracks commitments and fulfillment. Submit industry jobs and make ISK transfers separately in EVE.
