"""Merge delivery receipts without rewriting a newer provider or model configuration."""


def _unique(rows):
    result = {}
    selections = {}
    for row in rows if isinstance(rows, list) else ():
        key = row.get('id') if isinstance(row, dict) else None
        if key and isinstance(key, str):
            result[key] = None if key in result else row
            selection = tuple(row.get(k) for k in ('providerId', 'providerModelId', 'taskType'))
            if all(isinstance(part, str) and part for part in selection):
                if selection in selections:
                    result[key] = result[selections[selection]] = None
                selections[selection] = key
    return result


def _identity(model, provider):
    # A display rename is harmless. A different deployment, grant or wire model is not.
    site = (provider['id'], provider.get('endpoint'), provider.get('responsesEndpoint') or '',
            provider.get('autoComplete') is not False, provider.get('type'), provider.get('connectionVersion'))
    capability = tuple(model.get(key) for key in ('providerId', 'providerModelId', 'taskType', 'modelId',
                                                 'protocolId', 'protocolVersion'))
    if not all(isinstance(value, str) and value for value in capability[:5]):
        return None
    if model['taskType'] == 'chat':
        api = model.get('modelApi')
        bindings = api.get('bindings') if isinstance(api, dict) else None
        binding = bindings.get(provider['id']) if isinstance(bindings, dict) else None
        if not isinstance(binding, dict):
            return None
        return site, capability, binding.get('deploymentId'), binding.get('authorization')
    access = provider.get('modelAccess')
    if not isinstance(access, dict) or not isinstance(access.get('targets'), list):
        return None
    grants = [(target.get('operation'), target.get('endpointId'), target.get('version'),
               target.get('deploymentId'), target.get('url'), target.get('authMethod'))
              for target in access['targets'] if isinstance(target, dict)
              and target.get('protocolId') == model['protocolId']
              and target.get('operation') in ('create', 'upload', 'poll', 'download')]
    return (site, capability, sorted(grants, key=str)) if grants else None


def merge_model_deliveries(source, destination, receipts=None):
    """With no receipts, carry newer server-side successes through stale desktop autosaves."""
    if not isinstance(source, dict) or not isinstance(destination, dict):
        return False
    before = _unique(source.get('models'))
    after = _unique(destination.get('models'))
    original_sites = _unique(source.get('providers'))
    sites = _unique(destination.get('providers'))
    if receipts is None:
        receipts = (dict(id=row['id'], providerId=row.get('providerId'), success=row['lastSuccess'])
                    for row in before.values() if row and row.get('lastSuccess'))
    changed = False
    for receipt in receipts:
        if not isinstance(receipt, dict):
            continue
        key, pid = receipt.get('id'), receipt.get('providerId')
        if not isinstance(key, str) or not isinstance(pid, str):
            continue
        old, new = before.get(key), after.get(key)
        original, site = original_sites.get(pid), sites.get(pid)
        success = receipt.get('success')
        if (not old or not new or not site or not original or not old.get('providerModelId')
                or old.get('providerId') != pid or not isinstance(success, dict)
                or not old.get('protocolId') or success.get('protocolId') != old['protocolId']
                or success.get('connection') != original.get('connectionVersion')
                or type(success.get('version')) is not int or success['version'] <= 0
                or old.get('protocolVersion', success['version']) != success['version']
                or type(success.get('time')) is not int or success['time'] <= 0):
            continue
        identity = _identity(old, original)
        if identity is None or identity != _identity(new, site):
            continue
        prior = new.get('lastSuccess')
        if isinstance(prior, dict) and type(prior.get('time')) is int and prior['time'] >= success['time']:
            continue
        new['lastSuccess'] = {k: success[k] for k in ('connection', 'version', 'protocolId', 'time') if k in success}
        changed = True
    return changed
