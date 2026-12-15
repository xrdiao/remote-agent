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
const variants = [
  step('click',{ ...point, button, count:int(1,3) },['x','y']),
  step('activate',{ref:{...text(16),pattern:'^[0-9a-f]{16}$',description:'Recheck and click this visible control.'}}),
  step('activate',named,['name']),
  step('fill',{...named,text:text(2048)},['name','text']),
  step('move',point),
  step('drag',{ ...point, to_x:coordinate, to_y:coordinate, duration_ms:int(50,1200) },['x','y','to_x','to_y']),
  step('scroll',{ ...point, direction:{ type:'string', enum:['up','down','left','right'] }, ticks:int(1,20) }),
  step('key',{ key:{...text(64),description:'A key or chord, e.g. ctrl+a, shift+tab, enter, alt+f4.'} }),
  step('type',{ text:text(2048) }),
  step('wait',{ ms:int(1,2000) }),
];
const frame = { ...text(64), pattern:'^[a-f0-9]{64}$' };
const responseFields = {
  image:{oneOf:[{type:'boolean'},{type:'string',enum:['auto']}],default:true,
    description:'auto returns compact controls first and JPEG when controls are insufficient. false never returns a JPEG.'},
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
  let duration = 0, chars = 0;
  for (const [i, item] of steps.entries()) {
    const shape = variants.find(row => row.properties.action.enum[0] === item?.action
      && (item.action !== 'activate' || Object.hasOwn(row.properties,'ref') === Object.hasOwn(item,'ref')));
    const location = 'steps['+i+']';
    if (!shape) invalid(location+'.action','unsupported_action');
    const extra = Object.keys(item).find(key => !Object.hasOwn(shape.properties,key));
    if (extra !== undefined) invalid(location,'unexpected_field');
    for (const field of shape.required)
      if (!Object.hasOwn(item,field)) invalid(location+'.'+field,'required');
    try { checkArgs({ name:'computer_step', inputSchema:shape },item); }
    catch (error) { invalid(location+'.'+error.message.replace(/^invalid_/,''),'invalid_value'); }
    duration += item.timeout_ms ?? item.ms ?? item.duration_ms ?? (item.action === 'drag' ? 300 : 0);
    chars += item.text?.length ?? 0;
    if (duration>5000 || chars>2048) invalid(location,'batch_limit');
  }
}

export const computerHints = {
  computer_no_window:'No visible foreground window. Observe the full screen.',
  computer_element_missing:'No enabled match. Check the current name and role, or wait with timeout_ms.',
  computer_element_ambiguous:'Multiple targets match. Use an exact role or a current ref.',
  computer_elements_incomplete:'The control scan was truncated. Narrow the region or use a visible ref.',
  computer_elements_unavailable:'No accessibility provider. Inspect the JPEG and use image coordinates.',
  computer_fill_unconfirmed:'Field replacement could not be verified. Subsequent steps were not sent. Observe the field and check the original receipt before acting again.',
  computer_fill_unavailable:'No supported editable control. Observe and inspect focus before typing.',
  computer_focus_unconfirmed:'The field did not receive focus. No replacement keys were sent. Inspect the current screen.',
  computer_element_changed:'The control disappeared, was disabled or moved. Observe with elements=true for current refs.',
  computer_no_display:'Use a logged-in interactive desktop. Headless hosts can run RD in a private Xvfb session.',
  computer_wayland:'Wayland input is unavailable. Select an X11 desktop or a Windows interactive session.',
  computer_backend_missing:'Provide Python 3 with Pillow and a desktop backend (Linux X11 with XTest or Windows). RD_COMPUTER_PYTHON selects the interpreter.',
  computer_input_unavailable:'Desktop input is unavailable. Inspect computer_observe with view=status.',
  computer_view_changed:'The display geometry, target or focus changed. Observe again before acting.',
  computer_frame_changed:'The screen changed. Inspect the new frame before deciding what to do.',
  computer_out_of_bounds:'Use zero-based coordinates in the returned image, within width and height.',
  computer_key_unavailable:'Use a supported key name and modifiers. Check the active keyboard layout.',
  computer_text_limit:'On X11, split text steps needing Unicode into batches of at most 256 characters.',
  computer_text_unavailable:'This X11 keyboard cannot type the requested text directly. Unicode input requires xdotool.',
  computer_capture_failed:'Capture failed. Check desktop access and display support.',
  computer_input_unconfirmed:'Observe the desktop and recover the original receipt. Do not replay an uncertain batch.',
  computer_backend_timeout:'The desktop backend timed out. Check its status before continuing.',
  computer_unsupported:'Computer use requires a supported Windows or Linux X11 host.',
};
