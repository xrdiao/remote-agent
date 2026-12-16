const int = (minimum, maximum) => ({ type:'integer', minimum, maximum });
const text = maxLength => ({ type:'string', minLength:1, maxLength });
const coordinate = int(0,2047);
const point = { x:coordinate, y:coordinate };
const button = { type:'string', enum:['left','middle','right'] };
const step = (action, fields, required = Object.keys(fields)) => ({
  type:'object', additionalProperties:false, properties:{ action:{type:'string',enum:[action]}, ...fields },
  required:['action', ...required],
});
const named = {
  name:{...text(100),description:'Exact, unique accessible name in the active window.'},
  role:text(48), timeout_ms:{...int(0,5000),description:'Wait for this target before the step. Default 0.'},
};
const ref = {...text(16),pattern:'^[0-9a-f]{16}$',description:'Use a current visible control ref.'};
const variants = [
  step('wait_closed',{timeout_ms:{...int(0,5000),description:'Final step. Confirm destruction of the previous step’s window. Default 1500 ms.'}},[]),
  step('wait_window',{title:{...text(120),description:'Wait for this exact foreground title before using the new active window.'},
    timeout_ms:{...int(0,5000),description:'Default 1500 ms.'}},['title']),
  step('focus_window',{ref:{...ref,description:'A visible window ref from windows=true. Returns to active-window coordinates.'}}),
  step('click',{ ...point, button, count:int(1,3) },['x','y']),
  step('activate',{ref}),
  step('activate',named,['name']),
  step('fill',{ref,text:text(2048)}),
  step('fill',{...named,text:text(2048)},['text']),
  step('move',point),
  step('drag',{ ...point, to_x:coordinate, to_y:coordinate, duration_ms:int(50,1200) },['x','y','to_x','to_y']),
  step('scroll',{ ...point, direction:{ type:'string', enum:['up','down','left','right'] }, ticks:int(1,20) }),
  step('key',{ key:{...text(64),description:'A key or chord, e.g. ctrl+a, shift+tab, enter, alt+f4.'} }),
  step('hold',{key:{...text(96),pattern:'^[a-zA-Z0-9]+(?:[+][a-zA-Z0-9]+){0,5}$',
    description:'Hold simultaneous keys, e.g. up+right. Always released at step end.'},duration_ms:int(1,5000)}),
  step('type',{ text:text(2048) }),
  step('wait',{ ms:int(1,2000) }),
];
const frame = { ...text(64), pattern:'^[a-f0-9]{64}$' };
const responseFields = {
  windows:{type:'boolean',description:'Include visible application titles and window refs for focus_window.'},
  image:{enum:[true,false,'auto','base64','true','false'],default:true,
    description:'true attaches JPEG. Use base64 for text-only clients (image_base64 in JSON). auto prefers controls. false omits JPEG.'},
  elements:{type:'boolean',default:false,description:'Visible controls of the active window with click refs.'},
  wait_ms:{...int(0,5000),description:'Wait for a visual change from if_frame or the initial frame, or for wait_for.'},
  wait_for:{...text(100),description:'Exact visible control name. Default timeout 2500 ms. Implies elements.'},
  if_frame:frame,
};
export const observeFields = {
  view:{ type:'string',enum:['screen','active','status'],default:'screen' },
  max_edge:{ ...int(320,2048), default:1280 },
  region:{type:'object',description:'Crop the preview at this max_edge. The returned image has its own coordinates.',
    properties:{...point,width:int(1,2048),height:int(1,2048)},required:['x','y','width','height'],additionalProperties:false},
  ...responseFields,
};
export const actFields = {
  view_id:{ ...text(72), pattern:'^(?:3[2-9][0-9]|[4-9][0-9]{2}|1[0-9]{3}|20[0-3][0-9]|204[0-8])a?(?:r[0-9]{1,4}(?:_[0-9]{1,4}){3})?-[a-f0-9]{32}$' },
  ...responseFields, after_ms:{...int(0,2000),description:'Delay before capture, 0 with a wait or 150 ms otherwise.'},
  steps:{type:'array',minItems:1,maxItems:16,items:{oneOf:variants}},
};

// Use the same nested definitions for the schema and for dispatch preflight.
export function validateSteps(steps, checkArgs) {
  const invalid = (where, reason) => {
    throw Object.assign(Error('invalid_steps'),{fields:[where],diagnostic:{ field:where, reason }});
  };
  if (!Array.isArray(steps) || !steps.length || steps.length>16) invalid('steps','expected_1_to_16');
  let duration = 0, chars = 0, switched = false;
  for (const [i, item] of steps.entries()) {
    const shape = variants.find(row => row.properties.action.enum[0] === item?.action
      && (!['activate','fill'].includes(item.action) || Object.hasOwn(row.properties,'ref') === Object.hasOwn(item,'ref')));
    const location = 'steps['+i+']';
    if (!shape) invalid(location+'.action','unsupported_action');
    const extra = Object.keys(item).find(key => !Object.hasOwn(shape.properties,key));
    if (extra !== undefined) invalid(location,'unexpected_field');
    for (const field of shape.required)
      if (!Object.hasOwn(item,field)) invalid(location+'.'+field,'required');
    try { checkArgs({ name:'computer_step', inputSchema:shape },item); }
    catch (error) { invalid(location+'.'+error.message.replace(/^invalid_/,''),'invalid_value'); }
    if (item.action === 'hold') {
      const keys = item.key.toLowerCase().split('+');
      if (new Set(keys).size !== keys.length) invalid(location+'.key','duplicate_key');
    }
    if (item.action === 'wait_closed' && (!i || i !== steps.length-1 || !['key','activate','click'].includes(steps[i-1]?.action)))
      invalid(location,'finish_after_key_activate_or_click');
    if (item.action === 'wait_window' || item.action === 'focus_window') switched = true;
    else if (switched && (item.ref !== undefined || item.x !== undefined))
      invalid(location,'use_named_controls_after_window_change');
    const defaults = {drag:300,wait_window:1500,wait_closed:1500,focus_window:800};
    duration += item.timeout_ms ?? item.ms ?? item.duration_ms ?? defaults[item.action] ?? 0;
    chars += item.text?.length ?? 0;
    if (duration>5000 || chars>2048) invalid(location,'batch_limit');
  }
}

export const computerHints = {
  computer_field_selector_required:'Without a name or ref, fill needs a complete active-window view with one editable field. Observe view=active and image=auto.',
  computer_window_still_open:'The original window has not closed. Check the current view and any message before deciding. Do not resubmit blindly.',
  computer_window_timeout:'The expected window did not become active. Inspect the actual foreground before continuing. Do not repeat completed steps.',
  computer_window_missing:'This window reference is no longer visible. Choose a current ref from screen.windows.',
  computer_window_unavailable:'Window selection requires an interactive Windows desktop or X11 with xdotool.',
  computer_user_interrupted:'The pointer moved or keyboard modifiers were active. The batch stopped before the next input. Let the user finish before continuing.',
  computer_no_window:'No visible foreground window. Observe the full screen.',
  computer_element_missing:'No enabled match. Check the current name and role, or wait with timeout_ms.',
  computer_element_ambiguous:'Multiple targets match. Use an exact role or the desired control ref.',
  computer_elements_incomplete:'The control scan was truncated. Narrow the region or use a visible ref.',
  computer_elements_unavailable:'No accessible controls. Inspect the JPEG or observe with image=true before using coordinates.',
  computer_fill_unconfirmed:'Field text could not be verified. Subsequent steps were not sent. Observe the field and check the original receipt before acting again.',
  computer_fill_unavailable:'Use an editable text control. Chromium web fields on X11 require GTK 3 with GdkX11 and plain-text drops.',
  computer_focus_unconfirmed:'No confirmed keyboard target. No keys were sent for this step. Inspect the current screen.',
  computer_element_changed:'The control disappeared, was disabled or moved. Observe with elements=true for current refs.',
  computer_no_display:'Use a logged-in interactive desktop. Headless hosts can run RD in a private Xvfb session.',
  computer_wayland:'Wayland input is unavailable. Select an X11 desktop or a Windows interactive session.',
  computer_backend_missing:'Provide Python 3 with Pillow and a desktop backend (Linux X11 with XTest or Windows). RD_COMPUTER_PYTHON selects the interpreter.',
  computer_input_unavailable:'Desktop input is unavailable. Inspect computer_observe with view=status.',
  computer_view_changed:'The window or focus changed. Use the returned screen and its new view_id if present. Otherwise observe again. Continue only unfinished steps.',
  computer_frame_changed:'The screen changed. Check the returned frame or observe again if no frame was attached.',
  computer_out_of_bounds:'Use zero-based coordinates in the returned image, within width and height.',
  computer_key_unavailable:'Use a supported key name and modifiers. Check the active keyboard layout.',
  computer_text_limit:'Verified fields support up to 2048 characters including existing text. Raw X11 Unicode keyboard batches support 256 characters.',
  computer_text_unavailable:'Use fill or focus an accessible field for direct Unicode text. Raw X11 keyboard mapping requires xdotool.',
  computer_capture_failed:'Capture failed. Check desktop access and display support.',
  computer_input_unconfirmed:'Observe the desktop and recover the original receipt. Do not replay an uncertain batch.',
  computer_backend_timeout:'The desktop backend timed out. Check its status before continuing.',
  computer_unsupported:'Computer use requires a supported Windows or Linux X11 host.',
};
